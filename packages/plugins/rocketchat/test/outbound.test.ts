import { describe, expect, it } from "vitest";
import { convert, fromRocketChat } from "../src/lib/outbound.js";

/**
 * The dialect, both ways (§7.7).
 *
 * What happens to an **embed** on the way out is no longer here: it is the editor's `exportEmbeds`,
 * because a mail reply needs the identical thing, and it is tested in `editor-document`. What is left
 * is the half that is genuinely about RocketChat — its markdown is not markdown, in both directions.
 */

describe("converting markdown to RocketChat's dialect", () => {
    it("rewrites the three emphasis marks", () => {
        expect(convert("**bold**, *italic*, ~~struck~~")).toBe("*bold*, _italic_, ~struck~");
    });

    it("does not turn bold into italic on the way past", () => {
        // The bug this exists for: `**bold**` becomes `*bold*`, which a second pass would read as
        // italic and rewrite again.
        expect(convert("**bold**")).toBe("*bold*");
        expect(convert("__also bold__")).toBe("*also bold*");
        expect(convert("_italic_")).toBe("_italic_");
    });

    it("leaves code alone, inline and fenced", () => {
        expect(convert("use `**not bold**` here")).toBe("use `**not bold**` here");
        expect(convert("```\n**not bold**\n```")).toBe("```\n**not bold**\n```");
    });

    it("leaves a bullet list a bullet list, and a snake_case name intact", () => {
        expect(convert("- one\n- two")).toBe("- one\n- two");
        expect(convert("call read_file_now please")).toBe("call read_file_now please");
    });

    it("makes a heading bold, because a chat message has no headings", () => {
        expect(convert("## Deploy notes")).toBe("*Deploy notes*");
    });

    it("fences a table, which is the only way columns survive a chat", () => {
        const table = ["| host | state |", "| --- | --- |", "| web1 | up |", "| web2 | down |"].join("\n");
        expect(convert(table)).toBe(["```", ...table.split("\n"), "```"].join("\n"));
    });

    it("keeps a quotation and a link, which RocketChat has too", () => {
        expect(convert("> agreed\n[handbook](https://example.com)")).toBe("> agreed\n[handbook](https://example.com)");
    });
});

describe("line breaks on the way out", () => {
    it("keeps a newline a newline, and takes off markdown's hard-break markers", () => {
        expect(convert("first\nsecond")).toBe("first\nsecond");
        expect(convert("first\\\nsecond  \nthird")).toBe("first\nsecond\nthird");
        // An escaped backslash at the end of a line is a character, not a marker.
        expect(convert("C:\\\\\nnext")).toBe("C:\\\\\nnext");
        expect(convert("```\nkeep\\\n```")).toBe("```\nkeep\\\n```");
    });
});

describe("reading what RocketChat stores", () => {
    it("turns its bold and its strike into markdown's, and leaves italics alone", () => {
        expect(fromRocketChat("*bold*, _italic_, ~struck~")).toBe("**bold**, _italic_, ~~struck~~");
    });

    it("does not put asterisks through a snake_case name or a bullet list", () => {
        expect(fromRocketChat("call read_file_now")).toBe("call read_file_now");
        expect(fromRocketChat("- one\n- two")).toBe("- one\n- two");
    });

    it("leaves code alone, inline and fenced", () => {
        expect(fromRocketChat("`*not bold*`")).toBe("`*not bold*`");
        expect(fromRocketChat("```\n*not bold*\n```")).toBe("```\n*not bold*\n```");
    });

    it("survives the round trip, which is what a reply to your own message is", () => {
        const written = "**bold** and ~~struck~~";
        expect(fromRocketChat(convert(written))).toBe(written);
    });
});
