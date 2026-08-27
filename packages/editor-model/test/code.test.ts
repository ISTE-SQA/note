import { codeBlockTitle, documentCodeBlocks } from "../src/code";
import { describe, expect, it } from "vitest";

describe("the code blocks of a document", () => {
    it("finds each one with its language and its text", () => {
        const source = [
            "# Notes",
            "",
            "```ts",
            "const one = 1;",
            "```",
            "",
            "prose",
            "",
            "```sql",
            "select 1;",
            "```"
        ].join("\n");
        const blocks = documentCodeBlocks(source);
        expect(blocks.map((block) => [block.language, block.code])).toEqual([
            ["ts", "const one = 1;"],
            ["sql", "select 1;"]
        ]);
    });

    it("reads everything after the language as the block's name", () => {
        const blocks = documentCodeBlocks("```ts deploy script\nrun();\n```");
        expect(blocks[0]).toMatchObject({ language: "ts", name: "deploy script" });
    });

    it("has no name when the fence says only a language, and no language when it says nothing", () => {
        expect(documentCodeBlocks("```ts\nx\n```")[0]).toMatchObject({ language: "ts", name: "" });
        expect(documentCodeBlocks("```\nx\n```")[0]).toMatchObject({ language: "", name: "" });
    });

    it("names a range of the source, so the block can be found again", () => {
        const source = "before\n\n```ts\nconst one = 1;\n```\n\nafter";
        const block = documentCodeBlocks(source)[0]!;
        expect(source.slice(block.from, block.to)).toBe("```ts\nconst one = 1;\n```");
    });

    /**
     * The same rule `headingsIn` follows, and for the same reason: a fence inside a quote belongs to
     * the quote. Hoisting it out would put a row in the tree that the reader cannot point at.
     */
    it("ignores a fence nested inside another block", () => {
        const source = ["> quoted:", "> ```ts", "> const inside = 1;", "> ```", "", "```sql", "select 1;", "```"].join(
            "\n"
        );
        expect(documentCodeBlocks(source).map((block) => block.language)).toEqual(["sql"]);
    });

    it("finds nothing in a document with no fences", () => {
        expect(documentCodeBlocks("# Just prose\n\nwith `inline code` in it.")).toEqual([]);
    });
});

describe("what a code block is called", () => {
    it("prefers the name, then the language, then says Code", () => {
        expect(codeBlockTitle({ name: "deploy script", language: "ts" })).toBe("deploy script");
        expect(codeBlockTitle({ name: "", language: "ts" })).toBe("ts");
        expect(codeBlockTitle({ name: "", language: "" })).toBe("Code");
    });
});
