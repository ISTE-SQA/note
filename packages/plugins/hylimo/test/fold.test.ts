import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { blockEnd } from "../src/lib/fold.js";

/**
 * Folding, which has to read the text because there is no tree to ask.
 *
 * The cases that matter are the ones where a brace is not a brace: inside a string, after `//`,
 * inside `/* *\/`. A folder that trusted every `{` would fold to the wrong line — and silently, since
 * a fold that ends in the wrong place still looks like a fold.
 */

/** The range `blockEnd` reports for the line containing `at`, as the text between the braces. */
function foldedText(source: string, at: number): string | null {
    const doc = Text.of(source.split("\n"));
    const line = doc.lineAt(at);
    const range = blockEnd(doc, line.from, line.to);
    return range === null ? null : doc.sliceString(range.from, range.to);
}

describe("folding a SyncScript block", () => {
    it("folds from the opening brace to its partner", () => {
        const source = ["classDiagram {", '    Person = class("P")', "}"].join("\n");
        expect(foldedText(source, 0)).toBe('\n    Person = class("P")\n');
    });

    it("offers nothing on a line that opens no block", () => {
        const source = ["classDiagram {", '    Person = class("P")', "}"].join("\n");
        expect(foldedText(source, 20)).toBeNull();
    });

    it("offers nothing on a line that only closes one", () => {
        const source = ["classDiagram {", '    Person = class("P")', "}"].join("\n");
        expect(foldedText(source, source.length - 1)).toBeNull();
    });

    it("takes the innermost brace when a line opens two", () => {
        const source = ["a { b {", "    x", "} }"].join("\n");
        // The inner `{` is the one whose partner is the first `}`.
        expect(foldedText(source, 0)).toBe("\n    x\n");
    });

    it("ignores a brace inside a string", () => {
        const source = ["classDiagram {", '    class("a { b")', "}"].join("\n");
        expect(foldedText(source, 0)).toBe('\n    class("a { b")\n');
    });

    it("ignores a brace in a line comment", () => {
        const source = ["classDiagram {", "    // } not the end", "    x", "}"].join("\n");
        expect(foldedText(source, 0)).toBe("\n    // } not the end\n    x\n");
    });

    it("ignores a brace in a block comment, including one opened on an earlier line", () => {
        const source = ["classDiagram {", "    /* {", "       } */", "    x", "}"].join("\n");
        expect(foldedText(source, 0)).toBe("\n    /* {\n       } */\n    x\n");
    });

    it("does not fold a block whose brace is never closed", () => {
        expect(foldedText(["classDiagram {", "    x"].join("\n"), 0)).toBeNull();
    });

    it("does not fold an empty block, which has nothing to hide", () => {
        expect(foldedText("classDiagram {}", 0)).toBeNull();
    });

    it("is not fooled by an escaped quote inside a string", () => {
        const source = ["classDiagram {", '    class("say \\" { ")', "}"].join("\n");
        expect(foldedText(source, 0)).toBe('\n    class("say \\" { ")\n');
    });

    it("folds a nested block from its own line", () => {
        const source = ["classDiagram {", '    Person = class("P") {', "        public", "    }", "}"].join("\n");
        expect(foldedText(source, 20)).toBe("\n        public\n    ");
    });
});
