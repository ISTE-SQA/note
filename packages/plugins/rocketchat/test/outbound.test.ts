import { describe, expect, it } from "vitest";
import { convert, fromRocketChat, toRocketChat } from "../src/outbound.js";

/**
 * What the composer sends (§7.7).
 *
 * Two properties, and the second is the one that matters: the syntax has to come out as RocketChat's
 * own, and the things a chat message cannot carry have to leave as attachments rather than as
 * literal `!embed[...]` in somebody's transcript.
 */

const label = (containerId: string) => ({ title: `Page ${containerId}`, url: `https://note.test/c/${containerId}` });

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

describe("preparing a draft for sending", () => {
    it("turns a reference into a link and asks for nothing to be rendered", () => {
        const { text, exports } = toRocketChat(
            "see !embed[019ffb26-97c8-76b7-b059-acfe2f192816]{mode=link} for the rest",
            label
        );
        expect(text).toBe(
            "see [Page 019ffb26-97c8-76b7-b059-acfe2f192816](https://note.test/c/019ffb26-97c8-76b7-b059-acfe2f192816) for the rest"
        );
        expect(exports).toEqual([]);
    });

    it("renders an embed and links it as well, so the message says where the real thing is", () => {
        const { text, exports } = toRocketChat(
            "the numbers:\n\n!embed[019ffb2e-afd1-7187-83a9-4b06ab5f6911]{mode=embed}",
            label
        );
        expect(exports).toEqual(["019ffb2e-afd1-7187-83a9-4b06ab5f6911"]);
        expect(text).toBe(
            "the numbers:\n\n[Page 019ffb2e-afd1-7187-83a9-4b06ab5f6911](https://note.test/c/019ffb2e-afd1-7187-83a9-4b06ab5f6911)"
        );
    });

    it("handles several embeds without disturbing each other's offsets", () => {
        const { text, exports } = toRocketChat(
            "!embed[019ffb30-1111-7000-8000-000000000001]{mode=embed} then !embed[019ffb30-2222-7000-8000-000000000002]{mode=link}",
            label
        );
        expect(exports).toEqual(["019ffb30-1111-7000-8000-000000000001"]);
        expect(text).toBe(
            "[Page 019ffb30-1111-7000-8000-000000000001](https://note.test/c/019ffb30-1111-7000-8000-000000000001) then [Page 019ffb30-2222-7000-8000-000000000002](https://note.test/c/019ffb30-2222-7000-8000-000000000002)"
        );
    });

    it("ignores an embed inside a code fence, which is somebody showing the syntax", () => {
        const source = "```\n!embed[019ffb30-1111-7000-8000-000000000001]{mode=embed}\n```";
        const { text, exports } = toRocketChat(source, label);
        expect(exports).toEqual([]);
        expect(text).toBe(source);
    });

    it("converts the formatting around an embed in the same pass", () => {
        const { text } = toRocketChat("**look**: !embed[019ffb30-1111-7000-8000-000000000001]{mode=link}", label);
        expect(text).toBe(
            "*look*: [Page 019ffb30-1111-7000-8000-000000000001](https://note.test/c/019ffb30-1111-7000-8000-000000000001)"
        );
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
