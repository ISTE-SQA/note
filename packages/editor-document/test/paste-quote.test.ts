import { pasteSource } from "../src/editor/clipboard";
import { markdown } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState } from "@codemirror/state";
import { noteMarkdownExtensions } from "@note/editor-model";
import { describe, expect, it } from "vitest";

/**
 * A paste into a blockquote stays in it (`clipboard.ts`).
 *
 * A quote is a prefix on every line, so text inserted verbatim was quoted only as far as its first
 * line. `|` in the documents below is where the caret is.
 */

const language = markdown({ extensions: noteMarkdownExtensions });

function paste(doc: string, source: string): string {
    const at = doc.indexOf("|");
    const state = EditorState.create({
        doc: doc.replace("|", ""),
        selection: EditorSelection.cursor(at),
        extensions: [language]
    });
    const next = state.update(pasteSource(state, source)).state;
    const caret = next.selection.main.head;
    return next.doc.sliceString(0, caret) + "|" + next.doc.sliceString(caret);
}

describe("pasting into a quote", () => {
    it("quotes every pasted line, and a blank one without the trailing space", () => {
        expect(paste("> |", "first\nsecond\n\nthird")).toBe("> first\n> second\n>\n> third|");
    });

    it("keeps the rest of the caret's line inside the quote", () => {
        expect(paste("> before|after", " one\ntwo ")).toBe("> before one\n> two |after");
    });

    it("keeps the depth of a nested quote", () => {
        expect(paste(">> deep |", "a\nb")).toBe(">> deep a\n> > b|");
    });

    it("nests a quote pasted into a quote", () => {
        expect(paste("> |", "> said\n> before")).toBe("> > said\n> > before|");
    });

    it("keeps markdown structure inside the quote", () => {
        expect(paste("> |", "- one\n- two\n\n```\ncode\n```")).toBe("> - one\n> - two\n>\n> ```\n> code\n> ```|");
    });

    it("sets a table outside the quote, where it can become a table, and goes on quoting after it", () => {
        const table = "| a | b |\n| --- | --- |\n| 1 | 2 |";
        expect(paste("> |", `intro\n${table}\n\nafter`)).toBe(`> intro\n\n${table}\n\n> after|`);
        expect(paste("> |", `${table}\nafter`)).toBe(`> \n\n${table}\n\n> after|`);
        expect(paste("> x|y", `\n${table}`)).toBe(`> x\n\n${table}\n\n> |y`);
        expect(paste("> x|", `\n${table}`)).toBe(`> x\n\n${table}|`);
        // A blank line before the table is the one that ends the quote, not an empty line of it.
        expect(paste("> |", `intro\n\n${table}`)).toBe(`> intro\n\n${table}|`);
    });

    it("quotes a pasted table inside a fenced block with the rest of the block", () => {
        expect(paste("> |", "```\n| a | b |\n| --- | --- |\n```")).toBe("> ```\n> | a | b |\n> | --- | --- |\n> ```|");
    });

    it("leaves a paste outside a quote as it was", () => {
        expect(paste("plain |", "a\n\nb")).toBe("plain a\n\nb|");
    });

    it("does not quote a paste in front of the markers", () => {
        expect(paste("|> quoted", "a\nb")).toBe("a\nb|> quoted");
    });

    it("does not mistake a prompt in a fenced block for a quote", () => {
        expect(paste("```\n> |\n```", "ls\npwd")).toBe("```\n> ls\npwd|\n```");
    });

    it("quotes a paste into each of several carets", () => {
        const state = EditorState.create({
            doc: "> a\n\nb",
            selection: EditorSelection.create([EditorSelection.cursor(3), EditorSelection.cursor(6)]),
            extensions: [language, EditorState.allowMultipleSelections.of(true)]
        });
        expect(state.update(pasteSource(state, "x\ny")).state.doc.toString()).toBe("> ax\n> y\n\nbx\ny");
    });
});

describe("pasting Windows line endings", () => {
    const crlf = "# Title\r\n\r\nfirst\r\nsecond\r\n";

    it("puts the caret at the end of what landed in an empty document", () => {
        // The caret was placed by the length of the source with its `\r`s, one character past the end
        // per line, and CodeMirror refused the transaction: "Selection points outside of document".
        expect(paste("|", crlf)).toBe("# Title\n\nfirst\nsecond\n|");
    });

    it("does the same inside a quote and before text that goes on", () => {
        expect(paste("> |", "a\r\nb")).toBe("> a\n> b|");
        expect(paste("x|y", "a\r\nb\rc")).toBe("xa\nb\nc|y");
    });
});
