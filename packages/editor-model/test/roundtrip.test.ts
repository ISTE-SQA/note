import { describe, expect, it } from "vitest";
import { toAst } from "../src/ast.js";
import { FRAGMENT_MIME, createFragment, fragmentFlavours, readFragment } from "../src/fragment.js";
import { astToHtml, htmlToMarkdown } from "../src/html.js";

/**
 * PLAN.md calls copy/paste "the requirement most likely to be quietly broken later", so these run
 * first and over a corpus rather than over one hand-picked document.
 */

const ID = "0192f8a1-2b3c-7def-8123-456789abcdef";
const OTHER_ID = "0192f8a1-2b3c-7def-8123-456789abcdff";

const CORPUS: Record<string, string> = {
    empty: "",
    plain: "Just a sentence.",
    formatting: 'A paragraph with **bold**, *italic*, ~~struck~~ and `code()` and a [link](https://x.dev "T").',
    headings: "# Title\n\n## Sub *heading*\n\nBody text.",
    embedsInline: `Intro with !embed[${ID}]{mode=link} inline, and more prose after it.`,
    embedsBlock: `Before.\n\n!embed[${OTHER_ID}]{mode=embed}\n\nAfter.`,
    lists: "- one\n- two\n  - nested a\n  - nested b\n- three",
    deepLists: "- a\n  - b\n    - c\n      - d",
    looseList: "- first para\n\n  second para\n\n- next item",
    orderedFrom: "3. three\n4. four",
    tasks: "- [ ] todo\n- [x] done",
    taskNested: "- [x] parent\n  - [ ] child",
    embedInList: `- see !embed[${ID}]{mode=embed} here\n- plain`,
    table: "| Name | Qty | Price |\n| :--- | :-: | ---: |\n| Tea | 2 | 3.50 |\n| Coffee | 1 | 4.00 |",
    tableFormatting: "| **A** | `b` |\n| --- | --- |\n| [x](http://y.z) | a \\| b |",
    code: "```ts\nconst x: number = 1;\n```",
    backticks: "Use ``a ` b`` inline.\n\n````\n```\nnested\n```\n````",
    quote: "> quoted **text**\n>\n> second para",
    quoteList: "> - a\n> - b",
    quoteNested: "> outer\n>\n> > inner",
    image: '![alt text](https://x.dev/a.png "the title")',
    // A width is a property of the thing, and copying a thing copies its properties.
    sizedImage: "![alt text](https://x.dev/a.png){width=40}",
    sizedEmbed: `Before.\n\n!embed[${OTHER_ID}]{mode=embed,width=45}\n\nAfter.`,
    hardBreak: "line one\\\nline two",
    softWrap: "a paragraph that was\nsoft wrapped by the editor",
    punctuation: "snake_case_word, 5 * 3 = 15, a < b & c > d",
    everything: [
        "# Release notes",
        "",
        `!embed[${ID}]{mode=embed}`,
        "",
        "The **first** item is *done*; see [the ticket](https://x.dev/1).",
        "",
        "- [x] ship it",
        "- [ ] tell someone",
        "  - with a nested note",
        "",
        "| Step | Owner |",
        "| :--- | ----: |",
        "| Build | ana |",
        "",
        "```sh",
        "npm run check",
        "```",
        "",
        "> and a closing remark",
        "",
        "---"
    ].join("\n")
};

/**
 * Offsets are stripped because the same document written differently is still the same document,
 * and inline whitespace is normalised because html has no soft line breaks — a paragraph rewrapped
 * by the round-trip is not a loss of content.
 */
function stripSpans(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(stripSpans);
    }
    if (value !== null && typeof value === "object") {
        const node = value as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const [key, child] of Object.entries(node)) {
            if (key === "from" || key === "to") {
                continue;
            }
            out[key] =
                key === "value" && node["kind"] === "text" ? (child as string).replace(/\s+/g, " ") : stripSpans(child);
        }
        return out;
    }
    return value;
}

describe("clipboard round-trip", () => {
    for (const [name, source] of Object.entries(CORPUS)) {
        it(`restores ${name} exactly through our own flavour`, () => {
            expect(readFragment(fragmentFlavours(createFragment(source)))).toBe(source);
        });
    }

    it("collects the embeds a fragment references, deduplicated", () => {
        const fragment = createFragment(
            `!embed[${ID}]{mode=embed} and !embed[${ID}]{mode=embed} and !embed[${OTHER_ID}]`
        );
        expect(fragment.embeds).toEqual([
            { containerId: ID, mode: "embed" },
            { containerId: OTHER_ID, mode: "embed" }
        ]);
    });

    it("prefers our flavour over the html one", () => {
        const flavours = fragmentFlavours(createFragment("**kept**"));
        expect(readFragment({ ...flavours, "text/html": "<p>lost</p>", "text/plain": "lost" })).toBe("**kept**");
    });

    it("falls through to html when our payload is corrupt", () => {
        expect(readFragment({ [FRAGMENT_MIME]: "{not json", "text/html": "<p>from <b>html</b></p>" })).toBe(
            "from **html**"
        );
    });

    it("falls through to plain text when there is no html", () => {
        expect(readFragment({ "text/plain": "# still markdown" })).toBe("# still markdown");
    });

    it("returns empty for a clipboard with nothing we can read", () => {
        expect(readFragment({ "image/png": "…" })).toBe("");
    });
});

describe("html round-trip", () => {
    for (const [name, source] of Object.entries(CORPUS)) {
        it(`preserves the meaning of ${name} through html`, () => {
            const markdown = htmlToMarkdown(astToHtml(toAst(source)));
            expect(stripSpans(toAst(markdown))).toEqual(stripSpans(toAst(source)));
        });
    }
});
