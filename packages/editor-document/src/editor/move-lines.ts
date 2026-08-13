import type { ChangeSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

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
