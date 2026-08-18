// @vitest-environment jsdom
import {
    blockEmbedLine,
    embedSelection,
    land,
    removeEmbed,
    selectEmbed,
    selectedEmbed
} from "../src/editor/embed-select";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The rule that a block embed is one object, and the state that remembers which one is selected.
 *
 * A view rather than a bare state, because the selection is a `StateField` driven by effects and the
 * functions that set it take a view. No layout is involved — jsdom measures everything as zero and
 * none of this asks — so what is under test is exactly what can be wrong here: which card the field
 * holds after an edit, a caret move, or a deletion.
 */

const ID = "019ff718-3a5e-7524-b39a-4ff21aeeb9d8";
const EMBED = `!embed[${ID}]{mode=embed}`;
const REFERENCE = `!embed[${ID}]{mode=link}`;

let view: EditorView | undefined;

function open(doc: string): EditorView {
    view?.destroy();
    view = new EditorView({ state: EditorState.create({ doc, extensions: [embedSelection()] }) });
    return view;
}

afterEach(() => {
    view?.destroy();
    view = undefined;
});

describe("what counts as a block embed", () => {
    const doc = EditorState.create({ doc: `${EMBED}\n${REFERENCE}\nsee ${EMBED} here\n\n` }).doc;

    it("is a line that is one embed and nothing else", () => {
        expect(blockEmbedLine(doc, 0)?.text).toBe(EMBED);
    });

    it("is not a reference, which is a badge inside a sentence", () => {
        expect(blockEmbedLine(doc, doc.line(2).from)).toBeNull();
    });

    it("is not a paragraph that merely mentions one", () => {
        expect(blockEmbedLine(doc, doc.line(3).from)).toBeNull();
    });

    it("is not an empty line, and not a position outside the document", () => {
        expect(blockEmbedLine(doc, doc.line(4).from)).toBeNull();
        expect(blockEmbedLine(doc, -1)).toBeNull();
        expect(blockEmbedLine(doc, 9999)).toBeNull();
    });
});

describe("selecting a card", () => {
    it("holds the card, and parks the caret on the line below it", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        const line = view.state.doc.line(2);
        selectEmbed(view, line);
        expect(selectedEmbed(view.state)?.number).toBe(2);
        // Below it, because that position exists in the DOM and a position on the card's own line
        // does not — see the note at the top of `embed-select.ts`.
        expect(view.state.selection.main.head).toBe(line.to + 1);
    });

    it("parks above it when the card is the last line", () => {
        const view = open(`Above\n${EMBED}`);
        const line = view.state.doc.line(2);
        selectEmbed(view, line);
        expect(view.state.selection.main.head).toBe(line.from - 1);
    });

    it("is dropped by a selection this file did not make — a click, a command, the DOM", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        selectEmbed(view, view.state.doc.line(2));
        view.dispatch({ selection: EditorSelection.cursor(0), userEvent: "select" });
        expect(selectedEmbed(view.state)).toBeNull();
    });

    it("survives an edit above it, which moves the card", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        selectEmbed(view, view.state.doc.line(2));
        view.dispatch({ changes: { from: 0, insert: "New\n" } });
        expect(selectedEmbed(view.state)?.number).toBe(3);
        expect(selectedEmbed(view.state)?.text).toBe(EMBED);
    });

    it("is dropped when the card stops being one", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        const line = view.state.doc.line(2);
        selectEmbed(view, line);
        view.dispatch({ changes: { from: line.from, to: line.to, insert: "just text" } });
        expect(selectedEmbed(view.state)).toBeNull();
    });
});

describe("landing on the line beyond a card", () => {
    it("selects that line when it is another card", () => {
        const view = open(`${EMBED}\n${EMBED}\nBelow`);
        expect(land(view, 2, "start")).toBe(true);
        expect(selectedEmbed(view.state)?.number).toBe(2);
    });

    it("puts the caret in ordinary text, and lets go of whatever was selected", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        selectEmbed(view, view.state.doc.line(2));
        expect(land(view, 3, "start")).toBe(true);
        expect(selectedEmbed(view.state)).toBeNull();
        expect(view.state.selection.main.head).toBe(view.state.doc.line(3).from);
    });

    it("refuses a line outside the document, so the card stays selected", () => {
        const view = open(`Above\n${EMBED}`);
        selectEmbed(view, view.state.doc.line(2));
        expect(land(view, 3, "start")).toBe(false);
        expect(selectedEmbed(view.state)?.number).toBe(2);
    });
});

describe("Enter, with a card selected", () => {
    /** The keystroke as the editor receives it — the keymap is the thing under test here. */
    function pressEnter(view: EditorView): void {
        view.contentDOM.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true })
        );
    }

    it("opens a line under the card and puts the caret on it", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        const line = view.state.doc.line(2);
        selectEmbed(view, line);
        pressEnter(view);
        expect(view.state.doc.toString()).toBe(`Above\n${EMBED}\n\nBelow`);
        expect(view.state.selection.main.head).toBe(line.to + 1);
        expect(selectedEmbed(view.state)).toBeNull();
    });

    /**
     * The case the parked caret got backwards. With no line after it the caret sits at the *end of
     * the line before*, so the default keymap opened a line above the card.
     */
    it("opens it under the card even when the card is the last line", () => {
        const view = open(`Above\n${EMBED}`);
        const line = view.state.doc.line(2);
        selectEmbed(view, line);
        pressEnter(view);
        expect(view.state.doc.toString()).toBe(`Above\n${EMBED}\n`);
        expect(view.state.selection.main.head).toBe(view.state.doc.length);
    });

    it("is the ordinary line break when no card is selected", () => {
        const view = open(`Above\n${EMBED}\nBelow`);
        view.dispatch({ selection: EditorSelection.cursor(5), userEvent: "select" });
        pressEnter(view);
        // Whatever the default keymap does with it, this file does not touch the document.
        expect(view.state.doc.toString()).toContain(`${EMBED}\nBelow`);
    });
});

describe("removing an embed", () => {
    it("takes the line with it, so the paragraphs around it close up", () => {
        const state = EditorState.create({ doc: `Above\n${EMBED}\nBelow`, extensions: [embedSelection()] });
        const next = state.update(removeEmbed(state, state.doc.line(2))).state;
        expect(next.doc.toString()).toBe("Above\nBelow");
        expect(next.selection.main.head).toBe(6);
        expect(selectedEmbed(next)).toBeNull();
    });

    it("eats the newline before it when there is no line after", () => {
        const state = EditorState.create({ doc: `Above\n${EMBED}`, extensions: [embedSelection()] });
        const next = state.update(removeEmbed(state, state.doc.line(2))).state;
        expect(next.doc.toString()).toBe("Above");
        expect(next.selection.main.head).toBe(5);
    });

    it("empties a document that was nothing else", () => {
        const state = EditorState.create({ doc: EMBED, extensions: [embedSelection()] });
        const next = state.update(removeEmbed(state, state.doc.line(1))).state;
        expect(next.doc.toString()).toBe("");
        expect(next.selection.main.head).toBe(0);
    });
});
