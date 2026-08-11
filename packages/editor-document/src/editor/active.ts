import type { EditorState } from "@codemirror/state";

/**
 * "Is the cursor here?" — the question the whole live-preview idea rests on (ADR 0001).
 *
 * There are two answers, and using the wrong one is the difference between an editor that feels
 * right and one that fights you:
 *
 * - **Inline markup** reveals per *line*. Putting the cursor anywhere on a line shows that line's
 *   asterisks and brackets, and only that line's. Revealing per node instead would mean the markup
 *   around the word you are editing appears while the markup three words later stays hidden, and the
 *   text would shuffle sideways as you move through it.
 * - **Block widgets** — an embed, a table, a rule — reveal per *node*, because a widget cannot be
 *   half-replaced. The rule is the same one users already know from every editor that does this: put
 *   the cursor in it and you get the source.
 */

/** True when any selection range touches the line containing `pos`. */
export function lineIsActive(state: EditorState, pos: number): boolean {
    const line = state.doc.lineAt(pos);
    return rangesTouch(state, line.from, line.to);
}

/**
 * True when any selection range touches `[from, to]`.
 *
 * Touching includes the boundaries: a cursor sitting immediately after a widget is "in" it, so that
 * pressing Left at the start of the line after an embed reveals the embed instead of stepping over
 * something invisible.
 */
export function rangeIsActive(state: EditorState, from: number, to: number): boolean {
    return rangesTouch(state, from, to);
}

function rangesTouch(state: EditorState, from: number, to: number): boolean {
    for (const range of state.selection.ranges) {
        if (range.from <= to && range.to >= from) {
            return true;
        }
    }
    return false;
}
