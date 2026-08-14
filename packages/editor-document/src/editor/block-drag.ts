import { StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import {
    decodeEmbed,
    documentSections,
    embedFillsItsLine,
    parseMarkdown,
    type DocumentSection
} from "@note/editor-model";
import { moveLines } from "./move-lines.js";
import { createBlockGrip } from "./widgets.js";

/**
 * Picking up a **block** of a document: a heading with everything under it, a table, an embed.
 *
 * Until now only a task item had a grip (`task-drag.ts`), and it could only be dropped back into its
 * own list. A block goes anywhere the product accepts a container (ADR 0012): another document, a tab
 * strip, an empty pane, the file tree. That is the whole point of a document's sections being
 * containers (ADR 0011) — the thing under the pointer already *is* something with an id.
 *
 * ## What this file does and does not decide
 *
 * It draws the grips, it knows which source range each one covers, and it performs the one edit that
 * belongs to this document: **reordering within the page**. It does not know container ids — a
 * heading's section is a row in a tree this package cannot see — so the host supplies
 * {@link BlockDragOptions.begin}, which is what fills `dataTransfer` and makes the drag mean something
 * outside the editor.
 *
 * ## Dragging a block into another document does not move it
 *
 * It embeds it, or references it with shift, and the original stays where it was. Moving text between
 * documents is what cut and paste is for, and a drag that quietly deleted a section out of one page
 * while adding it to another is a lot of consequence for a gesture people make by accident. So the
 * only edit here is the in-page reorder, and it fires only when the drop lands in the document the
 * drag started in.
 */

/** A block that can be picked up, and enough about it for a host to name the container it is. */
export interface DraggableBlock {
    kind: "heading" | "embed" | "code";
    /** Source range of the whole block: a heading plus its section, an embed's line, a fenced block. */
    from: number;
    to: number;
    /** For an embed: the container it names, which is readable from the source. */
    containerId?: string;
    /** For a heading: its index path in the document's outline, which the host resolves to a row. */
    path?: number[];
}

export interface BlockDragOptions {
    /**
     * Called at `dragstart`, before anything else. The host fills `dataTransfer` here — it is the only
     * side that can, because naming the container a heading stands for means reading the container
     * tree. Returning without touching `dataTransfer` leaves a drag that only this document
     * understands, which still reorders correctly.
     */
    begin?(event: DragEvent, block: DraggableBlock): void;
}

interface DragState {
    /** Source lines, 1-based and inclusive. */
    first: number;
    last: number;
    /** The line the block would be inserted above; `doc.lines + 1` means "at the end". */
    insertBefore: number | null;
}

const setDrag = StateEffect.define<DragState | null>();

/** The grip. Absolutely positioned into the margin, so it costs the text no horizontal space. */
class BlockHandleWidget extends WidgetType {
    override eq(): boolean {
        // Every grip is the same grip; a heading that moved has not changed what its handle is.
        return true;
    }

    toDOM(): HTMLElement {
        return createBlockGrip();
    }

    /** The drag begins on this element, so its events must reach the listeners below. */
    override ignoreEvent(): boolean {
        return true;
    }
}

/** Every block in the document that can be picked up, in source order. */
export function draggableBlocks(state: EditorState): DraggableBlock[] {
    const source = state.doc.toString();
    const blocks: DraggableBlock[] = [];

    const walk = (sections: readonly DocumentSection[], path: number[]): void => {
        for (const [index, section] of sections.entries()) {
            const here = [...path, index];
            blocks.push({ kind: "heading", from: section.from, to: section.to, path: here });
            walk(section.children, here);
        }
    };
    walk(documentSections(source), []);

    // Block embeds — which is also how a table appears in a document, so the two cases are one — and
    // fenced code, which is a block a reader treats as one object even though it is still plain source.
    const cursor = parseMarkdown(source).cursor();
    do {
        if (cursor.name === "Embed" && embedFillsItsLine(cursor.node, source)) {
            const ref = decodeEmbed(source.slice(cursor.from, cursor.to));
            if (ref) {
                blocks.push({ kind: "embed", from: cursor.from, to: cursor.to, containerId: ref.containerId });
            }
        } else if (cursor.name === "FencedCode") {
            // Only at the top level. A fence inside a list item or a quote is part of that block, and
            // a grip that pulled it out on its own would leave the item it belonged to behind.
            if (cursor.node.parent?.name === "Document") {
                blocks.push({ kind: "code", from: cursor.from, to: cursor.to });
            }
        }
    } while (cursor.next());

    return blocks;
}

/** The block whose grip is on the line containing `pos`, if there is one. */
function blockAtLine(state: EditorState, pos: number): DraggableBlock | undefined {
    const line = state.doc.lineAt(pos);
    return draggableBlocks(state).find((block) => state.doc.lineAt(block.from).number === line.number);
}

function decorationsFor(state: EditorState, drag: DragState | null): DecorationSet {
    const marks: Range<Decoration>[] = [];
    for (const block of draggableBlocks(state)) {
        const line = state.doc.lineAt(block.from);
        marks.push(Decoration.line({ class: "cm-note-block-line" }).range(line.from));
        // `side: -1` puts the grip before everything else on the line, including the heading's own
        // replaced marker, so two blocks starting on one line cannot reorder their handles.
        marks.push(Decoration.widget({ widget: new BlockHandleWidget(), side: -1 }).range(line.from));
    }
    if (drag) {
        for (let number = state.doc.lineAt(drag.first).number; number <= drag.last; number++) {
            marks.push(Decoration.line({ class: "cm-note-block-dragging" }).range(state.doc.line(number).from));
        }
        if (drag.insertBefore != null) {
            const atEnd = drag.insertBefore > state.doc.lines;
            const line = state.doc.line(atEnd ? state.doc.lines : drag.insertBefore);
            marks.push(
                Decoration.line({ class: atEnd ? "cm-note-block-drop-after" : "cm-note-block-drop-before" }).range(
                    line.from
                )
            );
        }
    }
    return Decoration.set(marks, true);
}

const dragField = StateField.define<{ drag: DragState | null; decorations: DecorationSet }>({
    create: (state) => ({ drag: null, decorations: decorationsFor(state, null) }),
    update(value, transaction) {
        for (const effect of transaction.effects) {
            if (effect.is(setDrag)) {
                return { drag: effect.value, decorations: decorationsFor(transaction.state, effect.value) };
            }
        }
        if (transaction.docChanged) {
            // A drag cannot survive an edit: the line numbers it holds would no longer mean anything,
            // and the grips have to follow the headings that just moved.
            return { drag: null, decorations: decorationsFor(transaction.state, null) };
        }
        return value;
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations)
});

export function blockDrag(options: BlockDragOptions = {}): Extension {
    return [
        dragField,
        ViewPlugin.define((view) => {
            const drag = (): DragState | null => view.state.field(dragField, false)?.drag ?? null;
            /** Guards the deferred `dragstart` dispatch against a drag that is already over. */
            let ended = true;

            const clear = (): void => {
                ended = true;
                if (drag()) {
                    view.dispatch({ effects: setDrag.of(null) });
                }
            };

            /**
             * The mount point of the embed a drag started inside, if it started inside one.
             *
             * Two shapes reach here and neither is an ancestor of the other. A `dragstart` on the
             * **title strip** is the shell's own element several shadow roots down, retargeted on its
             * way out, so `event.target` arrives *as* the host. A `dragstart` on the **grip** the
             * embed draws for itself arrives as the grip, which is the host's *sibling* — both are
             * children of the wrapper that replaced the line — so `closest` from it never reaches the
             * host and has to be asked of the wrapper instead.
             */
            const embedHostFor = (target: HTMLElement | null): HTMLElement | null => {
                const host = target?.closest?.("[data-note-embed]");
                if (host) {
                    return host as HTMLElement;
                }
                const wrapper = target?.closest?.(".cm-note-embed-block");
                return wrapper?.querySelector<HTMLElement>("[data-note-embed]") ?? null;
            };

            /**
             * Where the drag started, as a block of this document.
             *
             * An embed is found by the **container it names**, not by where it sits. Its line is
             * replaced by a `block: true` decoration, and everything the replacement draws — the grip
             * included — is DOM that CodeMirror does not map back to a position: `posAtDOM` answers
             * with something that is not this line, `blockAtLine` then matches no block, and
             * `dragstart` returned without filling `dataTransfer` at all. So an embedded table could
             * not be dragged anywhere, while every heading above it could.
             *
             * An id is the better question anyway. It is what the drag is *for* — the payload names a
             * container — and it does not go stale when the widget is rebuilt under the pointer.
             *
             * A grip on an ordinary line is still resolved by position, because a heading and a fenced
             * block are ranges of text and have no id of their own until the host resolves one.
             */
            const blockFrom = (event: DragEvent): DraggableBlock | undefined => {
                const target = event.target as HTMLElement | null;
                const host = embedHostFor(target);
                if (host) {
                    const containerId = host.getAttribute("data-note-embed");
                    const embeds = draggableBlocks(view.state).filter((block) => block.kind === "embed");
                    const wanted = embeds.filter((block) => block.containerId === containerId);
                    if (wanted.length < 2) {
                        return wanted[0];
                    }
                    // The same container embedded twice: the two are different blocks in different
                    // places, so the one under the pointer is decided by which mount point this is.
                    // Both lists are the document's block embeds in source order.
                    const mounted = [...view.contentDOM.querySelectorAll(".cm-note-embed-block [data-note-embed]")];
                    const nth = mounted
                        .filter((el) => el.getAttribute("data-note-embed") === containerId)
                        .indexOf(host);
                    return wanted[nth] ?? wanted[0];
                }
                const grip = target?.closest?.(".cm-note-block-handle");
                return grip ? blockAtLine(view.state, view.posAtDOM(grip)) : undefined;
            };

            const onDragStart = (event: DragEvent): void => {
                const block = blockFrom(event);
                if (!block) {
                    return;
                }
                options.begin?.(event, block);

                const first = view.state.doc.lineAt(block.from).number;
                // `to` is the start of the next block, so the last line of *this* one is the line
                // before it — unless the block runs to the end of the document.
                const end = Math.max(block.from, block.to - 1);
                const last = view.state.doc.lineAt(end).number;
                ended = false;
                // Deferred by a tick, as in `task-drag`: decorating the source lines re-renders them,
                // and the element being re-rendered is the grip the pointer is holding. Replace it
                // inside the `dragstart` handler and the browser abandons the drag it was starting.
                setTimeout(() => {
                    if (!ended) {
                        view.dispatch({ effects: setDrag.of({ first, last, insertBefore: null }) });
                    }
                }, 0);
            };

            /** The line the block would land above, or null when the pointer is nowhere useful. */
            const targetFor = (event: DragEvent): number | null => {
                const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
                if (pos == null) {
                    return null;
                }
                const line = view.state.doc.lineAt(pos);
                const block = view.lineBlockAt(line.from);
                const middle = view.documentTop + (block.top + block.bottom) / 2;
                return event.clientY < middle ? line.number : line.number + 1;
            };

            const onDragOver = (event: DragEvent): void => {
                const active = drag();
                if (!active) {
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                if (event.dataTransfer) {
                    event.dataTransfer.dropEffect = "move";
                }
                const insertBefore = targetFor(event);
                if (insertBefore !== active.insertBefore) {
                    view.dispatch({ effects: setDrag.of({ ...active, insertBefore }) });
                }
            };

            const onDrop = (event: DragEvent): void => {
                const active = drag();
                if (!active) {
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                const insertBefore = targetFor(event) ?? active.insertBefore;
                clear();
                if (insertBefore != null) {
                    moveLines(view, active.first, active.last, insertBefore, "move.block");
                }
            };

            const onDragEnd = (): void => clear();

            // Capture, for the two reasons `task-drag` documents: a widget whose `ignoreEvent` is true
            // never reaches a handler registered the normal way, and capturing runs before
            // CodeMirror's own `drop`, which would otherwise paste the drag's `text/plain` into the
            // document as well as moving it.
            const dom = view.scrollDOM;
            dom.addEventListener("dragstart", onDragStart, true);
            dom.addEventListener("dragover", onDragOver, true);
            dom.addEventListener("drop", onDrop, true);
            dom.addEventListener("dragend", onDragEnd, true);

            return {
                destroy() {
                    dom.removeEventListener("dragstart", onDragStart, true);
                    dom.removeEventListener("dragover", onDragOver, true);
                    dom.removeEventListener("drop", onDrop, true);
                    dom.removeEventListener("dragend", onDragEnd, true);
                }
            };
        })
    ];
}
