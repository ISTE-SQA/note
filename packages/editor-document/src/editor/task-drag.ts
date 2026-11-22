import { syntaxTree } from "@codemirror/language";
import { StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { moveLines } from "./move-lines.js";

/**
 * Reordering a task list by dragging its items (`Note.md` §7.1).
 *
 * ## Why this is not `@github/task-lists-element`
 *
 * That package is the obvious candidate and it does not fit, for a reason worth writing down so the
 * question is not reopened. It operates on *rendered* markdown: it wants a `<task-lists>` element
 * wrapping a real `<ul class="contains-task-list">`, it reorders the `<li>` children itself with
 * `dropzone.before(dragging)`, and it reports the move as a pair of indices for the host to apply to
 * a `<textarea>` elsewhere on the page. Every one of those assumptions is wrong here:
 *
 * - There is no `<ul>`. ADR 0001 makes the markdown source the document, and CodeMirror renders it as
 *   a flat run of `.cm-line` divs. A task item's siblings are *every other line in the document*, so
 *   the indices it computes would not mean what it thinks they mean.
 * - The DOM is CodeMirror's. Moving a `.cm-line` out from under the view desynchronises it from the
 *   document and the next update overwrites the change or throws.
 * - There is no second source of truth to patch. The move *is* the edit.
 *
 * What is kept is its behaviour, because that is the part users recognise: grab a grip, the item
 * ghosts, a line shows where it will land, and dropping moves it.
 *
 * ## How it works
 *
 * The item's *source lines* are moved in a single transaction — which is what makes the reorder sync
 * to other peers, land in the undo history, and persist, exactly like typing would. A nested sublist
 * travels with its parent because lezer nests it inside the `ListItem`, so one node bound covers the
 * whole subtree.
 *
 * Listeners sit on the scroller in the *capture* phase rather than going through
 * `EditorView.domEventHandlers`, for two independent reasons. A handler registered the normal way
 * never sees an event that starts inside a widget whose `ignoreEvent` is true — which is exactly what
 * the grip is — and capturing means this runs before CodeMirror's own `drop`, which would otherwise
 * paste the drag's `text/plain` payload into the document as well as moving it. When no task drag is
 * in progress nothing is intercepted, so the host's own drop handling (dragging a container in to
 * embed it) is untouched.
 */

interface DragState {
    /** Source lines, 1-based and inclusive. */
    first: number;
    last: number;
    /** Start of the enclosing list, so an item cannot be dropped into a different one. */
    listFrom: number;
    /** The line the item would be inserted above; `doc.lines + 1` means "at the end". */
    insertBefore: number | null;
}

const setDrag = StateEffect.define<DragState | null>();

interface DragValue {
    drag: DragState | null;
    decorations: DecorationSet;
}

const dragField = StateField.define<DragValue>({
    create: () => ({ drag: null, decorations: Decoration.none }),
    update(value, transaction) {
        for (const effect of transaction.effects) {
            if (effect.is(setDrag)) {
                return {
                    drag: effect.value,
                    decorations: dragDecorations(transaction.state, effect.value)
                };
            }
        }
        // A drag cannot survive an edit: the line numbers it holds would no longer mean anything.
        return transaction.docChanged ? { drag: null, decorations: Decoration.none } : value;
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations)
});

/** The lines being carried, and the drop indicator. */
function dragDecorations(state: EditorState, drag: DragState | null): DecorationSet {
    if (!drag) {
        return Decoration.none;
    }
    const marks: Range<Decoration>[] = [];
    for (let number = drag.first; number <= drag.last; number++) {
        marks.push(Decoration.line({ class: "cm-note-task-dragging" }).range(state.doc.line(number).from));
    }
    if (drag.insertBefore != null) {
        const atEnd = drag.insertBefore > state.doc.lines;
        const line = state.doc.line(atEnd ? state.doc.lines : drag.insertBefore);
        marks.push(
            Decoration.line({ class: atEnd ? "cm-note-task-drop-after" : "cm-note-task-drop-before" }).range(line.from)
        );
    }
    return Decoration.set(marks, true);
}

/** The task `ListItem` containing `pos`, with the list it belongs to. */
function taskItemAt(state: EditorState, pos: number): { item: SyntaxNode; list: SyntaxNode } | null {
    for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
        if (node.name !== "ListItem") {
            continue;
        }
        let isTask = false;
        for (let child = node.firstChild; child; child = child.nextSibling) {
            if (child.name === "Task") {
                isTask = true;
                break;
            }
        }
        return isTask && node.parent ? { item: node, list: node.parent } : null;
    }
    return null;
}

/** The first and last source lines of a list item, 1-based. */
function itemLines(state: EditorState, item: SyntaxNode): { first: number; last: number } {
    return { first: state.doc.lineAt(item.from).number, last: state.doc.lineAt(item.to).number };
}

/**
 * The task a `dragstart` picked up by its grip, as the drag it starts — or nothing, if the drag did
 * not start on a task's grip. Fills `dataTransfer` with the item's text on the way.
 */
function pickUp(view: EditorView, event: DragEvent): DragState | undefined {
    const handle = (event.target as HTMLElement | null)?.closest?.(".cm-note-task-handle");
    if (!handle) {
        return undefined;
    }
    const found = taskItemAt(view.state, view.posAtDOM(handle));
    if (!found) {
        return undefined;
    }
    const { first, last } = itemLines(view.state, found.item);
    if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        // Dropping outside the editor should still produce the item's text, the way
        // dragging any other selection does.
        event.dataTransfer.setData(
            "text/plain",
            view.state.doc.sliceString(view.state.doc.line(first).from, view.state.doc.line(last).to)
        );
    }
    return { first, last, listFrom: found.list.from, insertBefore: null };
}

/** Where the pointer says the item should land, or null if this is not a valid target. */
function targetFor(view: EditorView, event: DragEvent, active: DragState): number | null {
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos == null) {
        return null;
    }
    const found = taskItemAt(view.state, pos);
    if (!found || found.list.from !== active.listFrom) {
        return null;
    }
    const { first, last } = itemLines(view.state, found.item);
    // Above or below the item as a whole, not the individual line under the pointer: a
    // wrapped task is one thing to the person dragging it.
    const block = view.lineBlockAt(view.state.doc.line(first).from);
    const end = view.lineBlockAt(view.state.doc.line(last).from);
    const middle = view.documentTop + (block.top + end.bottom) / 2;
    return event.clientY < middle ? first : last + 1;
}

/** Reordering task items by their grip, within the list they are in (see the module comment). */
export function taskDrag(): Extension {
    return [
        dragField,
        ViewPlugin.define((view) => {
            const drag = (): DragState | null => view.state.field(dragField, false)?.drag ?? null;
            /** Guards the deferred `dragstart` dispatch below against a drag that is already over. */
            let ended = true;

            const clear = (): void => {
                ended = true;
                if (drag()) {
                    view.dispatch({ effects: setDrag.of(null) });
                }
            };

            const onDragStart = (event: DragEvent): void => {
                const pending = pickUp(view, event);
                if (!pending) {
                    return;
                }
                // Deferred by a tick on purpose. Decorating the source lines re-renders them, and the
                // element being re-rendered is the grip the pointer is holding — replace it inside
                // the `dragstart` handler and the browser abandons the drag it was in the middle of
                // starting. By the next task the drag image has been taken and the DOM is ours again.
                ended = false;
                setTimeout(() => {
                    if (!ended) {
                        view.dispatch({ effects: setDrag.of(pending) });
                    }
                }, 0);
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
                const insertBefore = targetFor(view, event, active);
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
                const insertBefore = targetFor(view, event, active) ?? active.insertBefore;
                clear();
                if (insertBefore != null) {
                    moveLines(view, active.first, active.last, insertBefore, "move.task");
                }
            };

            const onDragEnd = (): void => clear();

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
