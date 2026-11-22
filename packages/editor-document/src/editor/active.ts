import { syntaxTree } from "@codemirror/language";
import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

/**
 * "Is the cursor here?" — the question the whole live-preview idea rests on (ADR 0001).
 *
 * Two things decide the answer, and both matter.
 *
 * ## 1. The editor has to be focused
 *
 * A document that has just loaded, or one the reader has clicked away from, has a selection at
 * offset 0 like any `EditorState` does — but nobody is editing it, so revealing the markup on
 * whatever line that selection happens to sit on is showing source to someone who is reading. The
 * first line of every document would open with its `#` showing. Focus is view state rather than
 * document state, so it is mirrored into the state here through `focusChangeEffect`; nothing else
 * can see it from a `StateField`.
 *
 * ## 2. What counts as "here" depends on what you are inside
 *
 * The obvious rule — reveal the line the cursor is on — is right for prose and wrong for everything
 * that is a *container*:
 *
 * - **A paragraph reveals whole**, and it used to reveal by line. A paragraph is one block of prose
 *   however many source lines it is written across — markdown joins them — so revealing only the line
 *   under the cursor put half a sentence in source and half rendered, with the `**` of a phrase
 *   showing while its closing pair two lines down stayed hidden. That is most obvious in a document
 *   that has been hard-wrapped, and it got worse once the content gained a measure and wrapped more.
 *   The old rule's worry — markup three sentences away appearing — is real and is the smaller of the
 *   two: it is bounded by the paragraph, and a paragraph is the unit the writer is editing.
 * - **A code block, a quote and a table reveal whole.** These are one thing to the person editing
 *   them. Clicking into a fenced block to change a line and getting the fences back two lines above,
 *   but not the language you are about to change, is the editor showing you its implementation. The
 *   whole construct switches to source together, fences and quote marks included, and switches back
 *   together when you leave.
 * - **A list does not reveal whole**, and this is the interesting exclusion. A list is a sequence of
 *   independent items, not one construct; revealing all of them because the cursor is in one would
 *   put every `-` and every `**` in a fifty-item list on screen at once. **An item does**, though —
 *   it is one sentence that happens to be wrapped, and its `-` is part of what is being edited even
 *   though the parser hangs it beside the paragraph rather than inside it. See {@link activeUnit}.
 *
 * ## 3. Some things never reveal
 *
 * A rule reveals like prose does — `---` is three characters a person types and edits. An embed does
 * not reveal at all, because its source is a uuid; see the note on `blockEmbed` in
 * `live-preview.ts`. That is a decision about the construct rather than about the cursor, so it
 * lives there and not here.
 */

/**
 * Block constructs that reveal as a whole. Outermost wins: code inside a quote reveals the quote.
 *
 * A list is still not a unit, which was the exclusion worth keeping: `BulletList` and `ListItem` are
 * absent, so the outermost match inside a list is the item's own `Paragraph`. A wrapped item reveals
 * whole; the forty-nine items around it do not.
 */
const BLOCK_UNITS = new Set(["Blockquote", "FencedCode", "Paragraph"]);

const setFocus = StateEffect.define<boolean>();

const focusField = StateField.define<boolean>({
    create: () => false,
    update(value, transaction) {
        for (const effect of transaction.effects) {
            if (effect.is(setFocus)) {
                return effect.value;
            }
        }
        return value;
    }
});

/** Mirrors the view's focus into the state so live preview can require it. */
export function trackFocus(): Extension {
    return [focusField, EditorView.focusChangeEffect.of((_state, focusing) => setFocus.of(focusing))];
}

/** True when this transaction is the one that changed focus — live preview must rebuild on it. */
export function focusChanged(effects: readonly StateEffect<unknown>[]): boolean {
    return effects.some((effect) => effect.is(setFocus));
}

/**
 * The range that reveals as one, for a position: the outermost enclosing block construct, or the
 * line when there is none.
 */
/**
 * Where an item's own text stops and the list nested under it begins.
 *
 * Without the cut, editing the third level of an outline would reveal the markers of both items above
 * it, since an item's range contains everything indented beneath it. The item is a unit; the outline
 * it is the root of is not.
 */
function ownContentEnd(item: SyntaxNode): number {
    for (let child = item.firstChild; child; child = child.nextSibling) {
        if (child.name === "BulletList" || child.name === "OrderedList") {
            return child.from;
        }
    }
    return item.to;
}

/**
 * The range that reveals its markup as one when the caret is at `pos`. The orphaned comment above
 * `ownContentEnd` ("The range that reveals as one…") is this function's.
 */
export function activeUnit(state: EditorState, pos: number): { from: number; to: number } {
    let unit: SyntaxNode | null = null;
    let item: SyntaxNode | null = null;
    for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
        if (BLOCK_UNITS.has(node.name)) {
            unit = node;
        } else if (node.name === "ListItem" && !item) {
            item = node;
        }
    }
    if (unit) {
        return { from: unit.from, to: unit.to };
    }
    // A list item, for the two positions inside one that no block encloses.
    //
    // `ListItem(ListMark, Paragraph)` — the marker is the paragraph's *sibling*, so the walk from a
    // `-` meets nothing in the set and used to fall through to the marker's own line. An item written
    // across two lines therefore half-revealed: the caret on the second line showed that line's
    // markup and the first line's too, both being one paragraph, while the `-` a centimetre away
    // stayed a bullet, because the question asked about it was about its line alone. A task item is
    // the same shape with the paragraph missing entirely — `ListItem(ListMark, Task(TaskMarker, …))` —
    // so a wrapped task revealed nothing but the line under the caret.
    //
    // The *innermost* item, unlike the outermost block above: a list is not a unit and neither is an
    // item's parent item, so editing a nested item leaves the one it is nested in rendered.
    if (item) {
        return { from: item.from, to: ownContentEnd(item) };
    }
    const line = state.doc.lineAt(pos);
    return { from: line.from, to: line.to };
}

/**
 * True when the selection is inside the construct containing `pos` — its block, or its line.
 *
 * Named for the line because that is what it means for prose, which is most of a document; see the
 * note above for where it means more than that.
 */
export function lineIsActive(state: EditorState, pos: number): boolean {
    if (!state.field(focusField, false)) {
        return false;
    }
    const unit = activeUnit(state, pos);
    return rangesTouch(state, unit.from, unit.to);
}

function rangesTouch(state: EditorState, from: number, to: number): boolean {
    for (const range of state.selection.ranges) {
        if (range.from <= to && range.to >= from) {
            return true;
        }
    }
    return false;
}
