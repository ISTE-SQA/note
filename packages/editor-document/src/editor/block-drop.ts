import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView } from "@codemirror/view";

/**
 * The line that says where a **block** is about to land, and the one rule for working out which line
 * that is.
 *
 * Two things drop blocks into a document and they used to disagree about how it looks. `block-drag.ts`
 * — a section picked up by its grip and reordered in the page — has always drawn a rule between two
 * blocks, which is what the gesture means. A **container** arriving from anywhere else (the sidebar, a
 * card in another editor, a cell of a table on the same page) drew CodeMirror's **text caret**: a thin
 * bar between two characters, offered in the middle of a word, promising an insertion that cannot
 * happen. Reported on 2026-08-27 as "it shows a cursor at arbitrary insert positions like for text,
 * not the blue lines in between where it would actually be inserted".
 *
 * The caret was not lying about the old behaviour, which is the part worth keeping in mind: an embed
 * really was written at the exact character under the pointer, splitting the line it landed in. Both
 * halves are fixed together — the promise and the thing promised — because fixing either alone leaves
 * the editor telling a different lie.
 *
 * A **reference** (shift) is still a caret, and correctly: it is a word, it goes in the sentence, and
 * a rule between two blocks would be the wrong promise for it.
 */

/** Where the block would land: a line number, `doc.lines + 1` for "after everything", or null. */
const setBlockDropLine = StateEffect.define<number | null>();

/**
 * The line under the pointer, in the sense a block drop means: above the line it is in if the pointer
 * is in that line's top half, below it otherwise.
 *
 * The **imprecise** `posAtCoords` — `false` as the second argument — because this is asked for
 * pointers in the margin either side of the text and below the last line, where the precise form
 * answers null and the indicator would blink out exactly where a drop still works. Its answer for a
 * point under the last line is the end of the document, which is where somebody pointing there means.
 */
export function insertionLineAt(view: EditorView, event: { clientX: number; clientY: number }): number | null {
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
    if (pos == null) {
        return null;
    }
    const line = view.state.doc.lineAt(pos);
    // **An empty line is one gap, not two.** Above it and below it are the same place — the same
    // character position, the same result — so offering both draws two rules for one outcome and asks
    // a question with one answer. It is most obvious in an empty table cell, which is nothing *but* an
    // empty line: the pointer crossing its middle flipped the rule from one edge to the other and
    // neither meant anything different (reported 2026-08-27).
    if (line.text.trim() === "") {
        return line.number;
    }
    const block = view.lineBlockAt(line.from);
    const middle = view.documentTop + (block.top + block.bottom) / 2;
    return event.clientY < middle ? line.number : line.number + 1;
}

/** Where that line number puts the text: the start of the line, or the end of the document. */
export function insertionPosFor(state: EditorState, line: number): number {
    return line > state.doc.lines ? state.doc.length : state.doc.line(line).from;
}

/** The mark itself — the same two classes the grip drag draws, so one gesture cannot look like two. */
function decorationsFor(state: EditorState, line: number | null): DecorationSet {
    if (line === null) {
        return Decoration.none;
    }
    const atEnd = line > state.doc.lines;
    const target = state.doc.line(atEnd ? state.doc.lines : line);
    return Decoration.set(
        Decoration.line({ class: atEnd ? "cm-note-block-drop-after" : "cm-note-block-drop-before" }).range(target.from)
    );
}

/**
 * Holds the line, and draws it.
 *
 * Cleared by any document change: a drag cannot survive an edit, and a line number held across one
 * would point at whatever had moved into its place.
 */
const dropLineField = StateField.define<{ line: number | null; decorations: DecorationSet }>({
    create: () => ({ line: null, decorations: Decoration.none }),
    update(value, transaction) {
        if (transaction.docChanged) {
            return { line: null, decorations: Decoration.none };
        }
        let line = value.line;
        for (const effect of transaction.effects) {
            if (effect.is(setBlockDropLine)) {
                line = effect.value;
            }
        }
        return line === value.line ? value : { line, decorations: decorationsFor(transaction.state, line) };
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations)
});

/** Shows the line, or takes it away. Cheap to call on every `dragover`: a repeat is a no-op. */
export function showBlockDropLine(view: EditorView, line: number | null): void {
    if ((view.state.field(dropLineField, false)?.line ?? null) === line) {
        return;
    }
    view.dispatch({ effects: setBlockDropLine.of(line) });
}

/** The line currently promised, so a drop can land exactly where the rule was drawn. */
export function blockDropLineOf(view: EditorView): number | null {
    return blockDropTarget(view.state);
}

/** The same question of a state, for the view plugin that draws the rule on a card (`block-rule.ts`). */
export function blockDropTarget(state: EditorState): number | null {
    return state.field(dropLineField, false)?.line ?? null;
}

/**
 * The field, and the class that silences the text caret while the rule is up.
 *
 * CodeMirror's `dropCursor` draws on any `dragover` whose default is prevented — it asks nothing about
 * what is being dragged — so without this the caret and the rule are on screen together, saying two
 * different things about one drop. Hidden in CSS rather than by dropping the extension, because the
 * same editor still wants the caret a moment later for text and for a shift-held reference.
 */
export function blockDropLine(): Extension {
    return [
        dropLineField,
        EditorView.editorAttributes.compute([dropLineField], (state): Record<string, string> =>
            state.field(dropLineField).line === null ? {} : { class: "cm-note-block-dropping" }
        )
    ];
}
