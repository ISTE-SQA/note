import { describe, expect, it } from "vitest";
import type { Block, Inline } from "../src/ast.js";
import { toAst } from "../src/ast.js";

const ID = "0192f8a1-2b3c-7def-8123-456789abcdef";

function blocks(source: string): Block[] {
    return toAst(source).blocks;
}

function only(source: string): Block {
    const parsed = blocks(source);
    expect(parsed).toHaveLength(1);
    return parsed[0]!;
}

function inlinesOf(block: Block): Inline[] {
    if (block.kind === "paragraph" || block.kind === "heading") {
        return block.children;
    }
    throw new Error(`no inline content in a ${block.kind}`);
}

describe("blocks", () => {
    it("reads paragraphs", () => {
        expect(only("Hello there.")).toMatchObject({
            kind: "paragraph",
            children: [{ kind: "text", value: "Hello there." }]
        });
    });

    it("reads atx and setext headings at every level", () => {
        for (let level = 1; level <= 6; level++) {
            expect(only(`${"#".repeat(level)} Heading`)).toMatchObject({ kind: "heading", level });
        }
        expect(only("Heading\n=======")).toMatchObject({ kind: "heading", level: 1 });
        expect(only("Heading\n-------")).toMatchObject({ kind: "heading", level: 2 });
    });

    it("strips the marker whitespace from a heading", () => {
        expect(inlinesOf(only("##   Spaced  "))).toEqual([{ kind: "text", from: 5, to: 11, value: "Spaced" }]);
    });

    it("reads blockquotes, including nested ones", () => {
        const quote = only("> outer\n>\n> > inner");
        expect(quote.kind).toBe("blockquote");
        const children = quote.kind === "blockquote" ? quote.children : [];
        expect(children.map((child) => child.kind)).toEqual(["paragraph", "blockquote"]);
    });

    it("reads bullet lists with nesting", () => {
        const list = only("- one\n- two\n  - nested");
        expect(list).toMatchObject({ kind: "list", ordered: false });
        const items = list.kind === "list" ? list.items : [];
        expect(items).toHaveLength(2);
        expect(items[1]!.children.map((child) => child.kind)).toEqual(["paragraph", "list"]);
    });

    it("reads ordered lists and their first number", () => {
        expect(only("3. three\n4. four")).toMatchObject({ kind: "list", ordered: true, start: 3 });
        expect(only("1. one")).toMatchObject({ kind: "list", ordered: true, start: 1 });
    });

    it("reads task lists", () => {
        const list = only("- [ ] todo\n- [x] done\n- plain");
        const items = list.kind === "list" ? list.items : [];
        expect(items.map((item) => item.checked)).toEqual([false, true, undefined]);
        expect(items[1]!.children[0]).toMatchObject({
            kind: "paragraph",
            children: [{ kind: "text", value: "done" }]
        });
    });

    it("reads fenced code with a language", () => {
        expect(only("```ts\nconst x = 1;\n```")).toMatchObject({
            kind: "code",
            language: "ts",
            value: "const x = 1;"
        });
    });

    it("reads fenced code without a language", () => {
        expect(only("```\nplain\n```")).toMatchObject({ kind: "code", value: "plain" });
    });

    it("reads an indented block as the paragraph it looks like", () => {
        // Indented code is not in the dialect: four spaces are how people line prose up.
        expect(only("    indented\n    lines")).toMatchObject({ kind: "paragraph" });
    });

    it("reads a markdown table as the prose it now is", () => {
        // There is no table in the dialect. Pipe syntax reaches the AST as paragraph text and is
        // read by `table-import.ts` alone, which replaces it with an embed of a real container.
        const source = "| A | B |\n| :- | -: |\n| 1 | 2 |";
        expect(only(source)).toMatchObject({ kind: "paragraph" });
    });

    it("reads thematic breaks", () => {
        expect(only("---")).toMatchObject({ kind: "thematicBreak" });
    });

    it("reads an embed alone in a paragraph as a block", () => {
        expect(only(`!embed[${ID}]{mode=link}`)).toMatchObject({
            kind: "embed",
            ref: { containerId: ID, mode: "link" }
        });
    });

    it("keeps an embed with prose around it inline", () => {
        const paragraph = only(`see !embed[${ID}] here`);
        expect(paragraph.kind).toBe("paragraph");
        expect(inlinesOf(paragraph).map((inline) => inline.kind)).toEqual(["text", "embed", "text"]);
    });

    it("drops link reference definitions rather than rendering them", () => {
        expect(blocks("[a]: https://x.dev")).toEqual([]);
    });

    it("keeps the text of an html block rather than losing it", () => {
        expect(only("<div>kept</div>")).toMatchObject({
            kind: "paragraph",
            children: [{ kind: "text", value: "<div>kept</div>" }]
        });
    });
});

describe("inline content", () => {
    it("reads emphasis, strong and strikethrough", () => {
        expect(inlinesOf(only("*a* **b** ~~c~~")).filter((inline) => inline.kind !== "text")).toMatchObject([
            { kind: "emphasis", children: [{ value: "a" }] },
            { kind: "strong", children: [{ value: "b" }] },
            { kind: "strike", children: [{ value: "c" }] }
        ]);
    });

    it("reads inline code without its backticks", () => {
        expect(inlinesOf(only("a ``b ` c`` d"))[1]).toMatchObject({ kind: "code", value: "b ` c" });
    });

    it("reads links with and without a title", () => {
        expect(inlinesOf(only('[text](https://x.dev "T")'))[0]).toMatchObject({
            kind: "link",
            href: "https://x.dev",
            title: "T",
            children: [{ kind: "text", value: "text" }]
        });
        expect(inlinesOf(only("[**bold**](https://x.dev)"))[0]).toMatchObject({
            kind: "link",
            href: "https://x.dev",
            children: [{ kind: "strong" }]
        });
    });

    it("reads autolinks and bare urls as links", () => {
        expect(inlinesOf(only("<https://x.dev>"))[0]).toMatchObject({ kind: "link", href: "https://x.dev" });
        expect(inlinesOf(only("see https://x.dev now"))[1]).toMatchObject({ kind: "link", href: "https://x.dev" });
    });

    it("points an address autolink at mailto:, and keeps the address as its text", () => {
        expect(inlinesOf(only("<alice@note.test>"))[0]).toMatchObject({
            kind: "link",
            href: "mailto:alice@note.test",
            children: [{ kind: "text", value: "alice@note.test" }]
        });
        expect(inlinesOf(only("<mailto:alice@note.test>"))[0]).toMatchObject({ href: "mailto:alice@note.test" });
        expect(inlinesOf(only("<https://bob@x.dev/a>"))[0]).toMatchObject({ href: "https://bob@x.dev/a" });
    });

    it("reads images", () => {
        expect(inlinesOf(only('![alt](a.png "T")'))[0]).toMatchObject({
            kind: "image",
            src: "a.png",
            alt: "alt",
            title: "T"
        });
    });

    it("reads a width written after an image, and claims the whole construct", () => {
        const inlines = inlinesOf(only("![alt](a.png){width=40}"));
        expect(inlines).toHaveLength(1);
        expect(inlines[0]).toMatchObject({ kind: "image", src: "a.png", width: 40, from: 0, to: 23 });
    });

    it("leaves braces that are not a width exactly where they are", () => {
        // The tail is an addition to the dialect however it is spelled, so it is claimed only when it
        // says something this understands. Anything else is the prose somebody wrote.
        const inlines = inlinesOf(only("![alt](a.png){citation needed}"));
        expect(inlines.map((inline) => inline.kind)).toEqual(["image", "text"]);
        expect(inlines[0]).not.toHaveProperty("width");
        expect(inlines[1]).toMatchObject({ value: "{citation needed}" });
    });

    it("reads hard breaks", () => {
        expect(inlinesOf(only("a\\\nb")).map((inline) => inline.kind)).toEqual(["text", "break", "text"]);
        expect(inlinesOf(only("a  \nb")).map((inline) => inline.kind)).toEqual(["text", "break", "text"]);
    });

    it("resolves escapes and entities into text, merged with their neighbours", () => {
        expect(inlinesOf(only("a\\*b"))).toMatchObject([{ kind: "text", value: "a*b" }]);
        expect(inlinesOf(only("a&amp;b"))).toMatchObject([{ kind: "text", value: "a&b" }]);
    });
});

describe("source offsets", () => {
    /** Every node must be sliceable out of the source, inside its parent, and after its sibling. */
    function check(source: string, node: { from: number; to: number }, parent?: { from: number; to: number }): void {
        expect(node.from).toBeGreaterThanOrEqual(0);
        expect(node.to).toBeLessThanOrEqual(source.length);
        expect(node.from).toBeLessThanOrEqual(node.to);
        if (parent) {
            expect(node.from).toBeGreaterThanOrEqual(parent.from);
            expect(node.to).toBeLessThanOrEqual(parent.to);
        }
    }

    function walkInlines(source: string, inlines: Inline[], parent: { from: number; to: number }): void {
        let previous = parent.from;
        for (const inline of inlines) {
            check(source, inline, parent);
            expect(inline.from).toBeGreaterThanOrEqual(previous);
            previous = inline.to;
            if (inline.kind === "strong" || inline.kind === "emphasis" || inline.kind === "strike") {
                walkInlines(source, inline.children, inline);
            }
            if (inline.kind === "link") {
                walkInlines(source, inline.children, inline);
            }
        }
    }

    function walkBlocks(source: string, list: Block[], parent: { from: number; to: number }): void {
        for (const block of list) {
            check(source, block, parent);
            switch (block.kind) {
                case "paragraph":
                case "heading":
                    walkInlines(source, block.children, block);
                    break;
                case "blockquote":
                    walkBlocks(source, block.children, block);
                    break;
                case "list":
                    for (const item of block.items) {
                        check(source, item, block);
                        walkBlocks(source, item.children, item);
                    }
                    break;
                default:
                    break;
            }
        }
    }

    const document = [
        "# Title *here*",
        "",
        `!embed[${ID}]{mode=embed}`,
        "",
        "A [link](https://x.dev) and **bold** and `code`.",
        "",
        "- [x] done",
        "  - nested *item*",
        "",
        "| A | B |",
        "| :- | -: |",
        "| 1 | **2** |",
        "",
        "```ts",
        "const x = 1;",
        "```",
        "",
        "> quoted",
        "",
        "---"
    ].join("\n");

    it("keeps every node inside its parent and in order", () => {
        walkBlocks(document, blocks(document), { from: 0, to: document.length });
    });

    it("slices back out of the source", () => {
        const parsed = blocks(document);
        expect(document.slice(parsed[0]!.from, parsed[0]!.to)).toBe("# Title *here*");
        expect(document.slice(parsed[1]!.from, parsed[1]!.to)).toBe(`!embed[${ID}]{mode=embed}`);
        const paragraph = parsed[2]!;
        expect(document.slice(paragraph.from, paragraph.to)).toBe("A [link](https://x.dev) and **bold** and `code`.");
        const link = inlinesOf(paragraph)[1]!;
        expect(document.slice(link.from, link.to)).toBe("[link](https://x.dev)");
        const strong = inlinesOf(paragraph)[3]!;
        expect(document.slice(strong.from, strong.to)).toBe("**bold**");
        const code = inlinesOf(paragraph)[5]!;
        expect(document.slice(code.from, code.to)).toBe("`code`");
    });

    it("gives a code block the span of its fences and a value without them", () => {
        const code = blocks(document).find((block) => block.kind === "code")!;
        expect(document.slice(code.from, code.to)).toBe("```ts\nconst x = 1;\n```");
        expect(code.kind === "code" && code.value).toBe("const x = 1;");
    });

    it("gives a list item the span of its own line", () => {
        const list = blocks(document).find((block) => block.kind === "list")!;
        const item = list.kind === "list" ? list.items[0]! : { from: 0, to: 0 };
        expect(document.slice(item.from, item.to)).toBe("- [x] done\n  - nested *item*");
    });
});
