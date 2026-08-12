import { describe, expect, it } from "vitest";
import { deriveTitle, toPlainText } from "../src/text.js";

const ID = "0192f8a1-2b3c-7def-8123-456789abcdef";

describe("toPlainText", () => {
    it("drops markup and keeps the words", () => {
        expect(toPlainText("A **bold** and *italic* and ~~struck~~ and `code` word.")).toBe(
            "A bold and italic and struck and code word."
        );
    });

    it("keeps link text and image alt text, not their urls", () => {
        expect(toPlainText('[the text](https://x.dev "t") and ![the alt](a.png)')).toBe("the text and the alt");
    });

    it("puts a blank line between blocks and a line between list items", () => {
        expect(toPlainText("# Title\n\nBody.\n\n- one\n- two\n  - nested")).toBe("Title\n\nBody.\n\none\ntwo\nnested");
    });

    it("keeps code verbatim", () => {
        expect(toPlainText("```ts\nconst x = 1;\nconst y = 2;\n```")).toBe("const x = 1;\nconst y = 2;");
    });

    it("reads pipe syntax as the prose it is — the dialect has no table", () => {
        expect(toPlainText("| A | B |\n| - | - |\n| 1 | 2 |")).toBe("| A | B |\n| - | - |\n| 1 | 2 |");
    });

    it("unwraps blockquotes", () => {
        expect(toPlainText("> quoted **text**")).toBe("quoted text");
    });

    // The server resolves the target's title separately; a copy of it here would be stale, and a
    // uuid in the index or in the agent's context is worse than nothing.
    it("renders an embed as nothing at all", () => {
        expect(toPlainText(`!embed[${ID}]{mode=embed}`)).toBe("");
        expect(toPlainText(`Before.\n\n!embed[${ID}]\n\nAfter.`)).toBe("Before.\n\nAfter.");
        expect(toPlainText(`x !embed[${ID}] y`)).toBe("x  y");
    });

    it("renders an empty document as an empty string", () => {
        expect(toPlainText("")).toBe("");
        expect(toPlainText("\n\n---\n\n")).toBe("");
    });
});

describe("deriveTitle", () => {
    it("prefers the first heading", () => {
        expect(deriveTitle("# The *title*\n\nBody")).toBe("The title");
        expect(deriveTitle("Body first.\n\n## Later heading")).toBe("Later heading");
        expect(deriveTitle("Setext\n======")).toBe("Setext");
    });

    it("falls back to the first paragraph", () => {
        expect(deriveTitle("A **plain** opening.\n\nMore text.")).toBe("A plain opening.");
    });

    it("flattens a soft-wrapped paragraph onto one line", () => {
        expect(deriveTitle("wrapped\nover\nlines")).toBe("wrapped over lines");
    });

    it("truncates a long paragraph on a word boundary", () => {
        const title = deriveTitle(`${"word ".repeat(60)}end`)!;
        expect(title.length).toBeLessThanOrEqual(121);
        expect(title.endsWith("word…")).toBe(true);
    });

    it("does not truncate a paragraph that fits", () => {
        const source = "x".repeat(120);
        expect(deriveTitle(source)).toBe(source);
    });

    it("is null when there is nothing to name the document after", () => {
        expect(deriveTitle("")).toBeNull();
        expect(deriveTitle("\n\n")).toBeNull();
        expect(deriveTitle(`!embed[${ID}]`)).toBeNull();
        expect(deriveTitle("---")).toBeNull();
    });
});
