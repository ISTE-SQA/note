import { describe, expect, it } from "vitest";
import { isBlockLevelEmbed, matchEmbed, noteMarkdownExtensions, parseMarkdown } from "../src/dialect.js";

const ID = "0192f8a1-2b3c-7def-8123-456789abcdef";

function nodeNames(source: string): string[] {
    const names: string[] = [];
    const cursor = parseMarkdown(source).cursor();
    do {
        names.push(cursor.name);
    } while (cursor.next());
    return names;
}

function node(source: string, name: string): { from: number; to: number } {
    const cursor = parseMarkdown(source).cursor();
    do {
        if (cursor.name === name) {
            return { from: cursor.from, to: cursor.to };
        }
    } while (cursor.next());
    throw new Error(`no ${name} in ${JSON.stringify(source)}`);
}

describe("the dialect", () => {
    it("is gfm plus the embed, minus indented code and tables", () => {
        expect(noteMarkdownExtensions).toHaveLength(5);
    });

    it("does not parse indented code — four spaces are prose", () => {
        expect(nodeNames("    not code\n    still not code")).not.toContain("CodeBlock");
        expect(nodeNames("```\ncode\n```")).toContain("FencedCode");
    });

    it("does not parse tables — pipe syntax is prose until the importer takes it", () => {
        const names = nodeNames("| a |\n| - |\n| b |");
        expect(names).not.toContain("Table");
        expect(names).toContain("Paragraph");
    });

    it("parses task lists, strikethrough and autolinks", () => {
        expect(nodeNames("- [x] done")).toContain("TaskMarker");
        expect(nodeNames("~~gone~~")).toContain("Strikethrough");
        expect(nodeNames("<https://x.dev>")).toContain("Autolink");
    });
});

describe("the embed node", () => {
    it("wraps the id in an EmbedTarget", () => {
        const source = `x !embed[${ID}] y`;
        expect(source.slice(node(source, "Embed").from, node(source, "Embed").to)).toBe(`!embed[${ID}]`);
        expect(source.slice(node(source, "EmbedTarget").from, node(source, "EmbedTarget").to)).toBe(ID);
    });

    it("wraps the option list, without its braces, in an EmbedOptions", () => {
        const source = `!embed[${ID}]{mode=link}`;
        expect(source.slice(node(source, "EmbedOptions").from, node(source, "EmbedOptions").to)).toBe("mode=link");
    });

    it("has no EmbedOptions when there are no options", () => {
        expect(nodeNames(`!embed[${ID}]`)).not.toContain("EmbedOptions");
        expect(nodeNames(`!embed[${ID}]{}`)).not.toContain("EmbedOptions");
    });

    it("leaves a half-typed option list as text rather than swallowing the paragraph", () => {
        const source = `!embed[${ID}]{mode=`;
        expect(source.slice(node(source, "Embed").from, node(source, "Embed").to)).toBe(`!embed[${ID}]`);
    });

    it("is not an embed when the id is not a container id", () => {
        expect(nodeNames("!embed[nope]")).not.toContain("Embed");
        expect(nodeNames("!embed[]")).not.toContain("Embed");
        expect(nodeNames("!embed[../../etc/passwd]")).not.toContain("Embed");
        expect(nodeNames(`!embed[${ID}`)).not.toContain("Embed");
    });

    it("does not parse inside code", () => {
        expect(nodeNames("```\n!embed[" + ID + "]\n```")).not.toContain("Embed");
        expect(nodeNames("`!embed[" + ID + "]`")).not.toContain("Embed");
    });
});

describe("matchEmbed", () => {
    it("reports the spans of what it matched", () => {
        const text = `!embed[${ID}]{mode=link}rest`;
        const match = matchEmbed(text, 0)!;
        expect(text.slice(match.targetFrom, match.targetTo)).toBe(ID);
        expect(text.slice(match.optionsFrom, match.optionsTo)).toBe("mode=link");
        expect(text.slice(match.to)).toBe("rest");
    });

    it("matches at an offset and nowhere else", () => {
        const text = `see !embed[${ID}]`;
        expect(matchEmbed(text, 0)).toBeNull();
        expect(matchEmbed(text, 4)).not.toBeNull();
    });
});

describe("isBlockLevelEmbed", () => {
    function embedNode(source: string) {
        const cursor = parseMarkdown(source).cursor();
        do {
            if (cursor.name === "Embed") {
                return cursor.node;
            }
        } while (cursor.next());
        throw new Error("no embed");
    }

    it("is true for an embed alone in its paragraph, whitespace aside", () => {
        for (const source of [`!embed[${ID}]`, `  !embed[${ID}]{mode=embed}  `, `a\n\n!embed[${ID}]\n\nb`]) {
            expect(isBlockLevelEmbed(embedNode(source), source)).toBe(true);
        }
    });

    it("is false when the paragraph says anything else", () => {
        for (const source of [`see !embed[${ID}]`, `!embed[${ID}] ok`, `!embed[${ID}] !embed[${ID}]`]) {
            expect(isBlockLevelEmbed(embedNode(source), source)).toBe(false);
        }
    });

    it("is true inside a list item, where the item's paragraph is the whole content", () => {
        const source = `- !embed[${ID}]\n- x`;
        expect(isBlockLevelEmbed(embedNode(source), source)).toBe(true);
    });
});
