// @vitest-environment jsdom
import { blockEmbedLine, embedSelection, removeEmbed, selectedEmbed } from "../src/editor/embed-select";
import { EditorSelection, EditorState, type SelectionRange } from "@codemirror/state";
import { describe, expect, it } from "vitest";

/**
 * The rule that a block embed is one object rather than a line of text with a caret in it.
 *
 * Everything here is state-level on purpose. The part that can be wrong is not the drawing — a ring
 * either appears or it does not, and a browser is the only place to find out — it is *where the
 * selection ends up*, and that is decided by a transaction filter and three commands that never touch
 * the DOM. So they are tested as what they are: a document in, a selection out.
 */

const ID = "019ff718-3a5e-7524-b39a-4ff21aeeb9d8";
const EMBED = `!embed[${ID}]{mode=embed}`;
const REFERENCE = `!embed[${ID}]{mode=link}`;

function docWith(text: string): EditorState {
    return EditorState.create({ doc: text, extensions: [embedSelection()] });
}

/** Where a caret put at `pos` actually ends up, once the filter has had it. */
function caretAt(state: EditorState, pos: number): SelectionRange {
    return state.update({ selection: EditorSelection.cursor(pos) }).state.selection.main;
}

describe("keeping the caret off an embed", () => {
    const state = docWith(`Above\n${EMBED}\nBelow`);
    const embedLine = state.doc.line(2);

    it("selects the whole line when a caret would land at its start", () => {
        const range = caretAt(state, embedLine.from);
        expect(range.empty).toBe(false);
        expect([range.from, range.to]).toEqual([embedLine.from, embedLine.to]);
    });

    it("does the same from its end, which is where → from the line above arrives", () => {
        const range = caretAt(state, embedLine.to);
        expect([range.from, range.to]).toEqual([embedLine.from, embedLine.to]);
    });

    it("leaves a caret in ordinary text alone", () => {
        expect(caretAt(state, 3).empty).toBe(true);
    });

    it("leaves the transaction's changes intact while replacing its selection", () => {
        // The filter answers with a second spec rather than a rewritten transaction; if it did not,
        // an edit that happened to move the caret onto a card would lose the edit. The anchor is in
        // the new document's coordinates — four characters further along than the line was.
        const next = state.update({ changes: { from: 0, insert: "New\n" }, selection: { anchor: 10 } }).state;
        expect(next.doc.line(1).text).toBe("New");
        expect(next.selection.main.empty).toBe(false);
        expect(next.doc.sliceString(next.selection.main.from, next.selection.main.to)).toBe(EMBED);
    });
});

describe("what counts as a block embed", () => {
    it("is a line that is one embed and nothing else", () => {
        const state = docWith(`${EMBED}`);
        expect(blockEmbedLine(state.doc, 0)?.text).toBe(EMBED);
    });

    it("is not a reference, which is a badge inside a sentence", () => {
        const state = docWith(`${REFERENCE}`);
        expect(blockEmbedLine(state.doc, 0)).toBeNull();
        expect(caretAt(state, 0).empty).toBe(true);
    });

    it("is not a paragraph that merely mentions one", () => {
        const state = docWith(`see ${EMBED} here`);
        expect(blockEmbedLine(state.doc, 0)).toBeNull();
    });

    it("is not an empty line, and not a position outside the document", () => {
        const state = docWith("\n\n");
        expect(blockEmbedLine(state.doc, 0)).toBeNull();
        expect(blockEmbedLine(state.doc, -1)).toBeNull();
        expect(blockEmbedLine(state.doc, 99)).toBeNull();
    });
});

describe("recognising the selection as an embed", () => {
    const state = docWith(`Above\n${EMBED}\nBelow`);
    const line = state.doc.line(2);

    it("is the line when the selection is exactly it", () => {
        const next = state.update({ selection: EditorSelection.range(line.from, line.to) }).state;
        expect(selectedEmbed(next)?.number).toBe(2);
    });

    it("is nothing when the selection merely runs through it", () => {
        const next = state.update({ selection: EditorSelection.range(0, state.doc.length) }).state;
        expect(selectedEmbed(next)).toBeNull();
    });

    it("is nothing when the selection is a caret in the text", () => {
        expect(selectedEmbed(state)).toBeNull();
    });
});

describe("removing an embed", () => {
    it("takes the line with it, so the paragraphs around it close up", () => {
        const state = docWith(`Above\n${EMBED}\nBelow`);
        const next = state.update(removeEmbed(state, state.doc.line(2))).state;
        expect(next.doc.toString()).toBe("Above\nBelow");
        expect(next.selection.main.head).toBe(6);
    });

    it("eats the newline before it when there is no line after", () => {
        const state = docWith(`Above\n${EMBED}`);
        const next = state.update(removeEmbed(state, state.doc.line(2))).state;
        expect(next.doc.toString()).toBe("Above");
        expect(next.selection.main.head).toBe(5);
    });

    it("empties a document that was nothing else", () => {
        const state = docWith(EMBED);
        const next = state.update(removeEmbed(state, state.doc.line(1))).state;
        expect(next.doc.toString()).toBe("");
        expect(next.selection.main.head).toBe(0);
    });

    it("selects the next card when two of them were stacked", () => {
        const state = docWith(`${EMBED}\n${EMBED}\nBelow`);
        const next = state.update(removeEmbed(state, state.doc.line(1))).state;
        expect(next.doc.line(1).text).toBe(EMBED);
        // The cursor `removeEmbed` asks for lands on the second card, and the filter turns it into a
        // selection of that one — deleting the top of a stack leaves the next one standing, selected.
        expect(selectedEmbed(next)?.number).toBe(1);
    });
});
