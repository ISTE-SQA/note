import { EditorView } from "@codemirror/view";

/**
 * The pair of brackets the caret is between, drawn like everything else in this editor.
 *
 * `bracketMatching` marks both brackets and leaves the look to its **base theme**, which is one
 * hard-coded value for every editor CodeMirror has ever been in: `#328c8252`, a teal that belongs to
 * no theme this product has. On a dark diagram it is a green-grey block behind a punctuation mark,
 * and it is the only green in the pane.
 *
 * The height is the second half of it. A mark decoration is an **inline box**, so its background is
 * the height of the *text* — 16px on a 21.8px line — and a bracket highlighted that way sits in a
 * short stripe beside a full-height current-line band, which is the same mismatch the selection had
 * (`lib/selection.ts`). The fix inline boxes have is a padding: it paints outside the box without
 * taking part in layout, so nothing moves and the two highlights agree about how tall a line is.
 *
 * `&.cm-focused` because that is the selector the base theme uses, and a theme only beats a base
 * theme by being mounted later — at *equal* specificity. Written any shorter it loses to the teal.
 */
export const bracketTheme = EditorView.theme({
    "&.cm-focused .cm-matchingBracket": {
        // The brand, quietly: this is a structural hint about the program, and the same blue already
        // marks the matched part of a completion. Quieter than a selection, which is the thing on
        // screen that has to stay loudest.
        background: "color-mix(in oklch, var(--brand, #3b82f6) 18%, transparent)",
        paddingBlock: "0.21em",
        borderRadius: "2px"
    },
    /** A bracket with nothing to match: the colour this product uses for text that is wrong. */
    "&.cm-focused .cm-nonmatchingBracket": {
        background: "color-mix(in oklch, var(--destructive, #ef4444) 20%, transparent)",
        color: "var(--destructive, #ef4444)",
        paddingBlock: "0.21em",
        borderRadius: "2px"
    }
});
