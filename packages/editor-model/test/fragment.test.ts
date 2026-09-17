import { describe, expect, it } from "vitest";
import {
    FRAGMENT_MIME,
    createFragment,
    fragmentFlavours,
    parseFragment,
    readFragment,
    serializeFragment
} from "../src/fragment.js";

const ID = "0192f8a1-2b3c-7def-8123-456789abcdef";

describe("createFragment", () => {
    it("carries the source and the ids it mentions", () => {
        expect(createFragment(`# T\n\n!embed[${ID}]{mode=link}`)).toEqual({
            version: 1,
            source: `# T\n\n!embed[${ID}]{mode=link}`,
            embeds: [{ containerId: ID, mode: "link" }]
        });
    });

    it("does not report an embed the document only talks about", () => {
        expect(createFragment(`\`!embed[${ID}]\``).embeds).toEqual([]);
    });
});

describe("serialisation", () => {
    it("round-trips", () => {
        const fragment = createFragment(`a !embed[${ID}] b`);
        expect(parseFragment(serializeFragment(fragment))).toEqual(fragment);
    });

    it("returns null rather than throwing on anything unusable", () => {
        for (const payload of [
            "",
            "{",
            "null",
            "[]",
            '"a string"',
            "{}",
            '{"version":2,"source":"x"}',
            '{"version":1}',
            '{"version":1,"source":42}'
        ]) {
            expect(parseFragment(payload)).toBeNull();
        }
    });

    it("keeps the source when the embed list is broken, and drops only the broken refs", () => {
        expect(parseFragment('{"version":1,"source":"x","embeds":"not an array"}')).toEqual({
            version: 1,
            source: "x",
            embeds: []
        });
        expect(
            parseFragment(`{"version":1,"source":"x","embeds":[{"containerId":"${ID}","mode":"link"},{"mode":"x"},7]}`)
        ).toEqual({ version: 1, source: "x", embeds: [{ containerId: ID, mode: "link" }] });
    });
});

describe("fragmentFlavours", () => {
    const source = `# T\n\n!embed[${ID}]\n\n- a\n- b`;
    const flavours = fragmentFlavours(createFragment(source));

    it("offers exactly the three flavours a copy writes", () => {
        expect(Object.keys(flavours).sort()).toEqual([FRAGMENT_MIME, "text/html", "text/plain"].sort());
    });

    it("puts the markdown source in text/plain, verbatim", () => {
        expect(flavours["text/plain"]).toBe(source);
    });

    it("puts rendered html in text/html", () => {
        expect(flavours["text/html"]).toContain("<h1>T</h1>");
        expect(flavours["text/html"]).toContain(`data-note-embed="${ID}"`);
    });

    it("puts the fragment itself in our own mime type", () => {
        expect(parseFragment(flavours[FRAGMENT_MIME])!.source).toBe(source);
    });
});

describe("readFragment", () => {
    it("ignores an html flavour that is only whitespace", () => {
        expect(readFragment({ "text/html": "  \n ", "text/plain": "**kept**" })).toBe("**kept**");
    });

    it("takes plain text as markdown, because that is what the editor assumes of everything", () => {
        expect(readFragment({ "text/plain": "- a\n- b" })).toBe("- a\n- b");
    });

    it("takes the plain text when the html is only that text, coloured by a code editor", () => {
        // What VS Code puts on the clipboard: a div per line and a styled span per token.
        const plain = "# Plan\n\n- **one**\n- `two`\n\n| a | b |\n| - | - |\n| 1 | 2 |";
        const html =
            `<meta charset='utf-8'><div style="color: #cccccc;background-color: #1f1f1f;white-space: pre;">` +
            plain
                .split("\n")
                .map((line) =>
                    line === "" ? "<br>" : `<div><span style="color: #569cd6;font-weight: bold;">${line}</span></div>`
                )
                .join("") +
            "</div>";
        expect(readFragment({ "text/html": html, "text/plain": plain })).toBe(plain);
    });

    it("still converts html that is formatted", () => {
        expect(readFragment({ "text/html": "<p>a <strong>b</strong></p>", "text/plain": "a b" })).toBe("a **b**");
    });

    it("is empty for an empty clipboard", () => {
        expect(readFragment({})).toBe("");
    });
});
