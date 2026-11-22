import { nextLine } from "./embed-nav.js";
import { syntaxTree } from "@codemirror/language";
import { EditorSelection, Prec, type EditorState, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { keymap } from "@codemirror/view";

/**
 * ↑/↓ stop on a divider instead of stepping over it.
 *
 * A rule is drawn by a block widget that replaces its line, and vertical motion in CodeMirror is
 * geometry rather than counting: it takes the caret's coordinates, moves them a line's height, and
 * asks what is at the new point. A divider is about a fifth of that height, so the point lands past
 * it, in the line beyond — and the line holding the `---` was unreachable from the keyboard. You could
 * click it, and clicking revealed the source exactly as intended, which is what made the omission look
 * like a decision rather than an accident of pixels.
 *
 * That is also why this is a keymap and not a change to what counts as atomic. Atomic ranges decide
 * where a caret may *stop* inside a line; nothing about them puts the caret on a line that vertical
 * motion flew over. The embed's stop above is the same rule for the same reason (`embed-nav.ts`), and
 * the two differ only in what they do on arrival: an embed becomes a selection, because its source is
 * a uuid nobody edits, while a divider simply takes the caret and shows the three characters it is
 * made of — the treatment every other piece of markup in this editor gets.
 */

/**
 * Whether a line is a divider, according to the parser rather than to a regular expression.
 *
 * The distinction matters in one direction: `---` written directly under a paragraph is a setext
 * heading's underline, not a rule, and stopping on it would be stopping on the second half of a
 * heading. The tree already knows which is which; a pattern over the line's text does not.
 */
export function isRule(state: EditorState, from: number): boolean {
    return syntaxTree(state).resolveInner(from, 1).name === "HorizontalRule";
}

/** Lands the caret on the divider the arrow key was about to cross. */
function step(view: EditorView, direction: -1 | 1): boolean {
    const line = nextLine(view, direction);
    if (!line || !isRule(view.state, line.from)) {
        return false;
    }
    // At the end coming up, at the start going down: the caret arrives where it would have arrived on
    // an ordinary line of three characters, so the next press carries on out of it.
    view.dispatch({
        selection: EditorSelection.cursor(direction === 1 ? line.from : line.to),
        scrollIntoView: true
    });
    return true;
}

/** ↑/↓ land on a divider's line instead of stepping over it. See the module comment. */
export function ruleNavigation(): Extension {
    // Above the default keymap, which would otherwise have moved past the line already.
    return Prec.high(
        keymap.of([
            { key: "ArrowDown", run: (view) => step(view, 1) },
            { key: "ArrowUp", run: (view) => step(view, -1) }
        ])
    );
}
