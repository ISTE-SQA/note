import { firstTable, markdownTableCells } from "../src/table-import.js";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { noteMarkdownExtensions } from "@note/editor-model";
import { describe, expect, it } from "vitest";

/**
 * The markdown-table importer, which is the only reader of pipe syntax left in the product.
 *
 * Both halves are load-bearing and fail in opposite directions. The *scanner* decides what is a
 * table at all: too eager and it eats a paragraph that happens to contain a pipe, replacing prose
 * with a container the user has to unpick by hand; too shy and a pasted table stays as pipes for
 * ever, because nothing else will ever render it. The *cell reader* decides what lands in the grid,
 * and everything it gets wrong is unrecoverable — the pipes are gone by then, so a dropped column or
 * a split cell cannot be traced back to anything.
 */

function state(doc: string): EditorState {
    return EditorState.create({ doc, extensions: [markdown({ extensions: noteMarkdownExtensions })] });
}

function found(doc: string): string | null {
    return firstTable(state(doc))?.source ?? null;
}

describe("firstTable", () => {
    it("finds a table and stops at the end of its rows", () => {
        expect(found("intro\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nafter")).toBe("| a | b |\n| - | - |\n| 1 | 2 |");
    });

    it("takes a table with no blank line above or below it", () => {
        expect(found("## Heading\n| a | b |\n| - | - |\n| 1 | 2 |\ntext right after")).toBe(
            "| a | b |\n| - | - |\n| 1 | 2 |"
        );
    });

    it("tolerates the leading spaces a paste often brings", () => {
        expect(found("  | a | b |\n  | - | - |\n  | 1 | 2 |")).toBe("  | a | b |\n  | - | - |\n  | 1 | 2 |");
    });

    it("leaves a paragraph that merely contains a pipe alone", () => {
        expect(found("run `lint | format | test` and see")).toBeNull();
        expect(found("a | b\nc | d")).toBeNull();
    });

    it("leaves a setext heading alone", () => {
        // `Title` over `-----` is a heading. Without the pipe test on the delimiter row it reads as
        // a one-column table, and the heading is silently converted into a container.
        expect(found("Title\n-----\n\nprose")).toBeNull();
    });

    it("requires the delimiter to agree with the header about the column count", () => {
        expect(found("| a | b | c |\n| - | - |\n| 1 | 2 |")).toBeNull();
    });

    it("ignores a table inside a fenced code block", () => {
        expect(found("```md\n| a | b |\n| - | - |\n```")).toBeNull();
    });

    it("finds a real table below a fenced sample of one", () => {
        expect(found("```md\n| a | b |\n| - | - |\n```\n\n| x | y |\n| - | - |\n| 1 | 2 |")).toBe(
            "| x | y |\n| - | - |\n| 1 | 2 |"
        );
    });

    it("ignores a quoted table, which has nowhere to put the embed", () => {
        expect(found("> | a | b |\n> | - | - |")).toBeNull();
    });
});

describe("markdownTableCells", () => {
    it("reads a table and drops the alignment row", () => {
        expect(markdownTableCells("| a | b |\n| --- | --- |\n| 1 | 2 |")).toEqual([
            ["a", "b"],
            ["1", "2"]
        ]);
    });

    it("drops an alignment row whichever way it is written", () => {
        expect(markdownTableCells("| a | b | c |\n| :--- | :---: | ---: |\n| 1 | 2 | 3 |")).toHaveLength(2);
    });

    it("unescapes a pipe, which never needs escaping again", () => {
        expect(markdownTableCells("| a \\| b | c |\n| --- | --- |")).toEqual([["a | b", "c"]]);
    });

    it("keeps markdown markup as the literal text it now is", () => {
        // Cells are plain text, so `**yes**` is four asterisks and a word — not bold, and not a lie
        // about being bold.
        expect(markdownTableCells("| bold |\n| --- |\n| **yes** |")).toEqual([["bold"], ["**yes**"]]);
    });

    it("reads a row written without the outer pipes", () => {
        expect(markdownTableCells("a | b\n--- | ---\n1 | 2")).toEqual([
            ["a", "b"],
            ["1", "2"]
        ]);
    });
});
