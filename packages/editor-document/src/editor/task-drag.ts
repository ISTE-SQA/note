import { syntaxTree } from "@codemirror/language";
import {
    StateEffect,
    StateField,
    type ChangeSpec,
    type EditorState,
    type Extension,
    type Range
} from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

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

function itemLines(state: EditorState, item: SyntaxNode): { first: number; last: number } {
    return { first: state.doc.lineAt(item.from).number, last: state.doc.lineAt(item.to).number };
}

/**
 * Moves the line block `[first, last]` so that it sits above line `insertBefore`.
 *
 * The awkward case is a block at the very end of the document, which has no trailing newline to take
 * with it; the newline *before* it is removed instead, so the document does not grow a blank line
 * every time the last task is dragged away from the bottom.
 */
function moveLines(view: EditorView, first: number, last: number, insertBefore: number): void {
    const doc = view.state.doc;
    if (insertBefore >= first && insertBefore <= last + 1) {
        return;
    }

    const text = doc.sliceString(doc.line(first).from, doc.line(last).to);
    const followed = last < doc.lines;
    const changes: ChangeSpec[] = [
        followed
            ? { from: doc.line(first).from, to: doc.line(last + 1).from, insert: "" }
            : { from: first > 1 ? doc.line(first - 1).to : doc.line(first).from, to: doc.line(last).to, insert: "" }
    ];

    if (insertBefore > doc.lines) {
        changes.push({ from: doc.length, to: doc.length, insert: `\n${text}` });
    } else {
        const at = doc.line(insertBefore).from;
        changes.push({ from: at, to: at, insert: `${text}\n` });
    }

    changes.sort((a, b) => (a as { from: number }).from - (b as { from: number }).from);
    view.dispatch({ changes, userEvent: "move.task" });
}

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
                const handle = (event.target as HTMLElement | null)?.closest?.(".cm-note-task-handle");
                if (!handle) {
                    return;
                }
                const found = taskItemAt(view.state, view.posAtDOM(handle));
                if (!found) {
                    return;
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
                // Deferred by a tick on purpose. Decorating the source lines re-renders them, and the
                // element being re-rendered is the grip the pointer is holding — replace it inside
                // the `dragstart` handler and the browser abandons the drag it was in the middle of
                // starting. By the next task the drag image has been taken and the DOM is ours again.
                ended = false;
                const pending = { first, last, listFrom: found.list.from, insertBefore: null };
                setTimeout(() => {
                    if (!ended) {
                        view.dispatch({ effects: setDrag.of(pending) });
                    }
                }, 0);
            };

            /** Where the pointer says the item should land, or null if this is not a valid target. */
            const targetFor = (event: DragEvent, active: DragState): number | null => {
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
                const insertBefore = targetFor(event, active);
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
                const insertBefore = targetFor(event, active) ?? active.insertBefore;
                clear();
                if (insertBefore != null) {
                    moveLines(view, active.first, active.last, insertBefore);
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
