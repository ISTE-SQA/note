import type { ChangeSpec, EditorState, Range } from "@codemirror/state";
import { Decoration, type EditorView } from "@codemirror/view";

/**
 * Moves the line block `[first, last]` so that it sits above line `insertBefore`.
 *
 * Shared by the two drags that reorder markdown in place — a task item within its list, and a block
 * within its page — because it is the same edit and its awkward case is easy to get wrong twice.
 *
 * That case is a block at the very end of the document, which has no trailing newline to take with
 * it; the newline *before* it is removed instead, so the document does not grow a blank line every
 * time the last block is dragged away from the bottom.
 *
 * The move is one transaction, which is what makes it sync to other peers, land in the undo history
 * and persist, exactly like typing would.
 */
export function moveLines(
    view: EditorView,
    first: number,
    last: number,
    insertBefore: number,
    userEvent: string
): void {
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
    view.dispatch({ changes, userEvent });
}

/** The line classes one drag draws with: the lines being carried, and the drop indicator either side. */
export interface LineDragClasses {
    dragging: string;
    dropBefore: string;
    dropAfter: string;
}

/**
 * Pushes onto `marks` a `dragging` line decoration for each of lines `first`..`last` (1-based), then —
 * when `insertBefore` is set — the drop indicator: above that line, or below the last one when it is
 * past the end of the document.
 */
export function markLineDrag(
    state: EditorState,
    marks: Range<Decoration>[],
    drag: { first: number; last: number; insertBefore: number | null },
    classes: LineDragClasses
): void {
    for (let number = drag.first; number <= drag.last; number++) {
        marks.push(Decoration.line({ class: classes.dragging }).range(state.doc.line(number).from));
    }
    if (drag.insertBefore != null) {
        const atEnd = drag.insertBefore > state.doc.lines;
        const line = state.doc.line(atEnd ? state.doc.lines : drag.insertBefore);
        marks.push(Decoration.line({ class: atEnd ? classes.dropAfter : classes.dropBefore }).range(line.from));
    }
}

/** Takes a `dragover` for a line drag: nobody else handles it, and the cursor says "move". */
export function acceptLineMove(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
    }
}

/** One listener of a line drag: the event, the handler, and whether it listens in the capture phase. */
export type LineDragListener = readonly [
    type: "dragstart" | "dragover" | "drop" | "dragend",
    listener: (event: DragEvent) => void,
    capture: boolean
];

/** Adds each listener to `dom` in order, and returns what removes them again in the same order. */
export function listenInOrder(dom: HTMLElement, listeners: readonly LineDragListener[]): () => void {
    for (const [type, listener, capture] of listeners) {
        dom.addEventListener(type, listener, capture);
    }
    return () => {
        for (const [type, listener, capture] of listeners) {
            dom.removeEventListener(type, listener, capture);
        }
    };
}
