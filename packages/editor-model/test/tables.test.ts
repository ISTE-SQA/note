import { findMarkdownTables, splitTableRow, tableCells } from "../src/tables.js";
import { describe, expect, it } from "vitest";

/**
 * The reader of GFM pipe syntax, which two very different callers depend on being the same reader:
 * the document plugin converts what this finds into a table container, and the agent's answers are
 * *drawn* from it. A disagreement between those two is a reply that renders as a grid and imports as
 * prose.
 *
 * Both directions of error are unrecoverable in one of the callers. Too eager and the importer eats a
 * paragraph that merely contains a pipe, replacing prose with a container somebody has to unpick by
 * hand. Too shy and the agent's table stays a wall of pipes, because nothing else will ever draw it.
 */

const sources = (source: string): string[] => findMarkdownTables(source).map((table) => table.source);

describe("findMarkdownTables", () => {
    it("finds a table and stops at the end of its rows", () => {
        expect(sources("intro\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nafter")).toEqual([
            "| a | b |\n| - | - |\n| 1 | 2 |"
        ]);
    });

    it("takes a table with no blank line above or below it", () => {
        expect(sources("## Heading\n| a | b |\n| - | - |\n| 1 | 2 |\ntext right after")).toEqual([
            "| a | b |\n| - | - |\n| 1 | 2 |"
        ]);
    });

    it("finds every table in one answer, without letting one open the next", () => {
        // The rows of the first must not be read as the header of a second: a body row followed by
        // another body row looks exactly like a header followed by a row that is not a delimiter,
        // which is why the scan resumes *after* the table rather than one line into it.
        expect(sources("| a |\n| - |\n| 1 |\n\nprose\n\n| b |\n| - |\n| 2 |")).toEqual([
            "| a |\n| - |\n| 1 |",
            "| b |\n| - |\n| 2 |"
        ]);
    });

    it("takes a header-only table, which is what a model writes for an empty result", () => {
        expect(sources("| a | b |\n| - | - |")).toEqual(["| a | b |\n| - | - |"]);
    });

    it("tolerates the leading spaces a paste often brings", () => {
        expect(sources("  | a | b |\n  | - | - |\n  | 1 | 2 |")).toEqual(["  | a | b |\n  | - | - |\n  | 1 | 2 |"]);
    });

    it("leaves a paragraph that merely contains a pipe alone", () => {
        expect(sources("run `lint | format | test` and see")).toEqual([]);
        expect(sources("a | b\nc | d")).toEqual([]);
    });

    it("leaves a setext heading alone", () => {
        expect(sources("Title\n-----\n\nprose")).toEqual([]);
    });

    it("requires the delimiter to agree with the header about the column count", () => {
        expect(sources("| a | b | c |\n| - | - |\n| 1 | 2 |")).toEqual([]);
    });

    it("ignores a table inside a fenced block, and finds the real one below it", () => {
        // The agent explaining pipe syntax in a code sample is the case: what is inside the fence is
        // the sample, and what is under it is a table.
        expect(sources("```md\n| a | b |\n| - | - |\n```\n\n| x | y |\n| - | - |\n| 1 | 2 |")).toEqual([
            "| x | y |\n| - | - |\n| 1 | 2 |"
        ]);
    });

    it("ignores a quoted table, which has nowhere to put an embed and no column to draw in", () => {
        expect(sources("> | a | b |\n> | - | - |")).toEqual([]);
    });

    it("reports the span it found, so a caller can replace exactly it", () => {
        const source = "before\n\n| a |\n| - |\n| 1 |\n\nafter";
        const [table] = findMarkdownTables(source);
        expect(source.slice(table!.from, table!.to)).toBe("| a |\n| - |\n| 1 |");
    });

    it("reads the alignment the delimiter row asks for", () => {
        const [table] = findMarkdownTables("| a | b | c | d |\n| :--- | :---: | ---: | --- |");
        expect(table!.align).toEqual(["left", "center", "right", null]);
    });
});

describe("cells", () => {
    it("reads a table and drops the alignment row", () => {
        const [table] = findMarkdownTables("| a | b |\n| --- | --- |\n| 1 | 2 |");
        expect(tableCells(table!)).toEqual([
            ["a", "b"],
            ["1", "2"]
        ]);
    });

    it("drops an alignment row whichever way it is written", () => {
        const [table] = findMarkdownTables("| a | b | c |\n| :--- | :---: | ---: |\n| 1 | 2 | 3 |");
        expect(tableCells(table!)).toHaveLength(2);
    });

    it("unescapes a pipe, which never needs escaping again", () => {
        const [table] = findMarkdownTables("| a \\| b | c |\n| --- | --- |");
        expect(tableCells(table!)).toEqual([["a | b", "c"]]);
    });

    it("keeps a cell's markdown, because a renderer will want it", () => {
        // The importer's cells are plain text — a container cell holds blocks, and `**yes**` in one
        // is four asterisks and a word. The reader draws the same cell as bold. Both start here, so
        // the scan hands the source through and neither decision is taken for the other.
        const [table] = findMarkdownTables("| bold |\n| --- |\n| **yes** |");
        expect(tableCells(table!)).toEqual([["bold"], ["**yes**"]]);
    });

    it("reads a row written without the outer pipes", () => {
        const [table] = findMarkdownTables("a | b\n--- | ---\n1 | 2");
        expect(tableCells(table!)).toEqual([
            ["a", "b"],
            ["1", "2"]
        ]);
    });

    it("keeps a ragged row ragged rather than inventing a cell", () => {
        expect(splitTableRow("| a | b |")).toEqual(["a", "b"]);
        expect(splitTableRow("| a |")).toEqual(["a"]);
    });
});
