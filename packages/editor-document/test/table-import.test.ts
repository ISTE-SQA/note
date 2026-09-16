import { firstTable } from "../src/editor/table-import.js";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { noteMarkdownExtensions } from "@note/editor-model";
import { describe, expect, it } from "vitest";

/**
 * The markdown-table importer, which is the only reader of pipe syntax left in the product.
 *
 * What is tested here is the half the importer still owns: which span of a **document** is a table,
 * given a syntax tree to ask about fenced code. Too eager and it eats a paragraph that happens to
 * contain a pipe, replacing prose with a container the user has to unpick by hand; too shy and a
 * pasted table stays as pipes for ever, because the editor will never render it.
 *
 * The cells, and the line rules under all of this, are `@note/editor-model`'s (`tables.test.ts`) —
 * the same scan now also draws the agent's answers, which have no editor and nothing to convert.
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
