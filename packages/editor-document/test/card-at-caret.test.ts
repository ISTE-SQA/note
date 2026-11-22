import { cardAtCaret } from "../src/editor/embed-placement";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";

/**
 * A card made at the caret — `/table`, `/embed`, the phone's table and embed panels — goes on a line
 * of its own, and a sentence is never cut in two to make one.
 */

const CARD = "!embed[019ff718-3a5e-7524-b39a-4ff21aeeb9d8]{mode=embed}";

function place(doc: string, from: number, to = from): { doc: string; caret: number } {
    const state = EditorState.create({ doc });
    const next = state.update(cardAtCaret(state, from, to, CARD)).state;
    return { doc: next.doc.toString(), caret: next.selection.main.head };
}

describe("a card made at the caret", () => {
    it("takes an empty line", () => {
        expect(place("Above\n\nBelow", 6).doc).toBe(`Above\n${CARD}\n\nBelow`);
    });

    it("takes the start of a line and pushes the line down", () => {
        expect(place("Above\nSentence", 6).doc).toBe(`Above\n${CARD}\nSentence`);
    });

    it("goes after a line the caret is at the end of, with a line to go on writing", () => {
        const { doc, caret } = place("A sentence\nNext", 10);
        expect(doc).toBe(`A sentence\n${CARD}\n\nNext`);
        expect(doc.slice(caret)).toBe("\nNext");
    });

    it("goes after a line the caret is in the middle of, without cutting it", () => {
        expect(place("Half way", 4).doc).toBe(`Half way\n${CARD}\n`);
    });

    it("replaces the command that asked for it", () => {
        expect(place("Text /table", 5, 11).doc).toBe(`Text \n${CARD}\n`);
        expect(place("/table", 0, 6).doc).toBe(`${CARD}\n`);
    });
});
