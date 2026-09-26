import { StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import {
    decodeEmbed,
    documentSections,
    embedFillsItsLine,
    parseMarkdown,
    type DocumentSection
} from "@note/editor-model";
import { ruleGone, theOnlyRule } from "./block-drop.js";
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

/**
 * Whether one of this document's own blocks is being dragged **right now**.
 *
 * Asked by the container drop (`containers.ts`), which answers for the space around a card that this
 * file deliberately lets through: over an embed the two of them are the only listeners left, and a
 * block of this page moving within this page is a reorder of text, not an embed of the section it
 * happens to be.
 */
export function draggingABlock(state: EditorState): boolean {
    return state.field(dragField, false)?.drag != null;
}

/**
 * The line a block being dragged in this page would land above, for the view plugin that draws that
 * promise on a card (`block-rule.ts`). Null when nothing is in the air, or when it is over nowhere.
 */
export function blockDragTarget(state: EditorState): number | null {
    return state.field(dragField, false)?.drag?.insertBefore ?? null;
}

export function blockDrag(options: BlockDragOptions = {}): Extension {
    return [
        dragField,
        ViewPlugin.define((view) => {
            const drag = (): DragState | null => view.state.field(dragField, false)?.drag ?? null;
            /** Guards the deferred `dragstart` dispatch against a drag that is already over. */
            let ended = true;
            /**
             * This half's claim on the one rule the page shows (`block-drop.ts`), told apart from the
             * container drop's claim in the same editor: both draw through `block-rule.ts`, and a
             * registration keyed by the view had each of them cancelling the other's.
             */
            const promise = {};

            const clear = (): void => {
                ended = true;
                ruleGone(promise);
                if (drag()) {
                    view.dispatch({ effects: setDrag.of(null) });
                }
            };

            /**
             * Where the drag started, as a block of this document — or nothing, if it is not ours.
             *
             * Read from **`composedPath()`** rather than from `event.target`, and that is the whole of
             * what makes an embedded container able to have drags of its own. `target` is retargeted
             * at every shadow boundary it crosses, so a word dragged inside a table cell arrives here
             * as the card the table is mounted in — indistinguishable from the card being dragged by
             * its caption. The page took it as exactly that: measured on 2026-08-26, dragging text
             * from one cell to another filled `dataTransfer` with the *table's* id, and every drop of
             * it was read as an attempt to embed the table inside itself. The path is not retargeted
             * (every root here is `mode: "open"`), so the element the person actually took hold of is
             * `path[0]`, several shadow roots down and named.
             *
             * The first `.cm-editor` on the way out is whose drag it is. That is the same rule the
             * caption in `EmbeddedContainer.vue` already states — the strip is chrome, and everything
             * below it belongs to the container inside — said in a way that also settles a card
             * nested in a cell, whose caption belongs to the *cell's* editor and not to this one.
             *
             * Then it has to be a **grip**: this page's own (`.cm-note-block-handle`) or an embed's
             * caption (`data-note-embed-grip`). Without that test the table's own chrome — a row grip,
             * the header checkbox, a stray text selection in a label — would start a drag of the whole
             * table, because those are inside no editor at all.
             */
            const blockFrom = (event: DragEvent): DraggableBlock | undefined => {
                const path = event.composedPath().filter((node): node is Element => node instanceof Element);
                const editor = path.findIndex((element) => element.classList.contains("cm-editor"));
                if (editor < 0 || path[editor] !== view.dom) {
                    return undefined;
                }
                const inside = path.slice(0, editor);
                const grip =
                    inside.find((element) => element.matches(".cm-note-block-handle, [data-note-embed-grip]")) ??
                    // **A picture is its own grip.** Drawn without chrome (ADR 0011) it has no caption
                    // to take hold of, so the gesture a person makes is to drag the picture — which is
                    // a gesture the browser already knows, and answers by putting the image in the
                    // drag as a file. Taken as a block here instead, it moves rather than arriving
                    // back on the page as a second copy of itself.
                    inside.find((element) => element.matches('.cm-note-embed-block [data-note-embed-chrome="none"]'));
                if (!grip) {
                    return undefined;
                }

                /**
                 * An embed is found by the **container it names**, not by where it sits. Its line is
                 * replaced by a `block: true` decoration, and everything the replacement draws — the
                 * grip included — is DOM that CodeMirror does not map back to a position: `posAtDOM`
                 * answers with something that is not this line, `blockAtLine` then matches no block,
                 * and `dragstart` returned without filling `dataTransfer` at all. So an embedded table
                 * could not be dragged anywhere, while every heading above it could.
                 *
                 * An id is the better question anyway. It is what the drag is *for* — the payload
                 * names a container — and it does not go stale when the widget is rebuilt under the
                 * pointer.
                 */
                const wrapper = inside.find((element) => element.classList.contains("cm-note-embed-block"));
                const host = wrapper?.querySelector<HTMLElement>("[data-note-embed]");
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
                        .filter((element) => element.getAttribute("data-note-embed") === containerId)
                        .indexOf(host);
                    return wanted[nth] ?? wanted[0];
                }

                // A grip on an ordinary line is resolved by position, because a heading and a fenced
                // block are ranges of text and have no id of their own until the host resolves one.
                return blockAtLine(view.state, view.posAtDOM(grip));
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

            /**
             * Whether the pointer is over a container **mounted inside this document**.
             *
             * This is the one place a block drag has to stop being sure of itself. Everywhere else in
             * the page the only thing a drop can mean is "reorder", so claiming it in the capture
             * phase is right and is what keeps CodeMirror's own `drop` from pasting the drag's
             * `text/plain` in as well. An embedded container is different: since ADR 0072 a table cell
             * is a document, and it can take a container exactly as this page can — so a drop aimed at
             * one has a second, better meaning, and the page must not answer for it.
             *
             * Which it did. Measured on 2026-08-26: a card dragged from a page into a cell of a table
             * on that same page did **nothing at all** — the capture handler took the drop before it
             * had left the page's own scroller, and reordered the card to where it already was. The
             * cell never saw the drag; neither did the shell, so there was not even a tab to explain
             * where it went.
             *
             * `.cm-note-embed-block` and not `[data-note-embed]`: a plugin's view lives in a shadow
             * root, so `event.target` for anything inside it is retargeted on the way out and arrives
             * as the mount point's ancestor rather than the mount point.
             */
            const overEmbed = (event: DragEvent): boolean =>
                event.target instanceof Element && event.target.closest(".cm-note-embed-block") !== null;

            /** Takes the drag for this page: the insertion line, and the drop that follows it. */
            const claim = (event: DragEvent): void => {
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
                // Registered whether or not it changed, because the register is about *this*
                // `dragover` — a rule nobody re-claims is a rule the pointer has left behind
                // (`block-drop.ts`).
                if (insertBefore === null) {
                    ruleGone(promise);
                } else {
                    theOnlyRule(promise, standBack);
                }
                if (insertBefore !== active.insertBefore) {
                    view.dispatch({ effects: setDrag.of({ ...active, insertBefore }) });
                }
            };

            /** Puts the indicator away without claiming anything: somebody inside is taking this. */
            const standBack = (): void => {
                ruleGone(promise);
                const active = drag();
                if (active && active.insertBefore !== null) {
                    view.dispatch({ effects: setDrag.of({ ...active, insertBefore: null }) });
                }
            };

            const onDragOver = (event: DragEvent): void => {
                if (drag() && !overEmbed(event)) {
                    claim(event);
                }
            };

            /**
             * The second half of the same decision, one phase later.
             *
             * Over an embed the capture handler let the event through, so by the time it comes back up
             * every target inside has had its say — and `defaultPrevented` is how the rest of the
             * product asks whether one of them took it (`EditorPane.onDragOverBubble`, the `<td>`
             * handlers in the table plugin). If nothing did, this is still a drop on the page and the
             * reorder is still the right answer: an image, a picture card, anything that does not
             * accept containers is simply a block that can be dragged past.
             */
            const onDragOverLate = (event: DragEvent): void => {
                if (!drag() || !overEmbed(event)) {
                    return;
                }
                if (event.defaultPrevented) {
                    standBack();
                    return;
                }
                claim(event);
            };

            /** Performs the reorder. Only ever reached for a drop this page is answering for. */
            const take = (event: DragEvent): void => {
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

            const onDrop = (event: DragEvent): void => {
                if (drag() && !overEmbed(event)) {
                    take(event);
                }
            };

            const onDropLate = (event: DragEvent): void => {
                if (!drag() || !overEmbed(event)) {
                    return;
                }
                if (event.defaultPrevented) {
                    // The embed took it — a cell of a table, most likely, which has just embedded what
                    // was dropped. Nothing to move here, and the grip's decoration goes.
                    clear();
                    return;
                }
                take(event);
            };

            const onDragEnd = (): void => clear();

            // Capture, for the two reasons `task-drag` documents: a widget whose `ignoreEvent` is true
            // never reaches a handler registered the normal way, and capturing runs before
            // CodeMirror's own `drop`, which would otherwise paste the drag's `text/plain` into the
            // document as well as moving it. Over an embed the pair below take the bubble phase
            // instead, which is the same arbitration everything else in the product uses — and safe
            // from that second reason, because CodeMirror ignores an event that came out of a widget
            // whose `ignoreEvent` is true (`eventBelongsToEditor`), which every embed's is.
            const dom = view.scrollDOM;
            dom.addEventListener("dragstart", onDragStart, true);
            dom.addEventListener("dragover", onDragOver, true);
            dom.addEventListener("drop", onDrop, true);
            dom.addEventListener("dragover", onDragOverLate);
            dom.addEventListener("drop", onDropLate);
            dom.addEventListener("dragend", onDragEnd, true);

            return {
                destroy() {
                    dom.removeEventListener("dragstart", onDragStart, true);
                    dom.removeEventListener("dragover", onDragOver, true);
                    dom.removeEventListener("drop", onDrop, true);
                    dom.removeEventListener("dragover", onDragOverLate);
                    dom.removeEventListener("drop", onDropLate);
                    dom.removeEventListener("dragend", onDragEnd, true);
                }
            };
        })
    ];
}
