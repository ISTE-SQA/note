import { embeddedFiles, linkedPages, parseWikitext, type Block, type ListBlock } from "../service/wikitext.js";
import { describe, expect, it } from "vitest";

/**
 * The renderer is the feature (§7.8), so these are about what wikitext *means* rather than about
 * what the component draws: get the AST right and the drawing is a `v-for`.
 */

function blocks(source: string): Block[] {
    return parseWikitext(source).blocks;
}

function first(source: string): Block {
    return blocks(source)[0];
}

describe("comments", () => {
    it("hides a commented-out block, markers included", () => {
        const source = [
            "=== Schedule ===",
            "<!--",
            "'''9:00''' Departure from the university",
            "",
            "Routes:",
            "* https://example.test/tour (1h)",
            "-->",
            "",
            "After"
        ].join("\n");
        expect(blocks(source)).toEqual([
            { kind: "heading", level: 3, content: [{ kind: "text", text: "Schedule" }] },
            { kind: "paragraph", content: [{ kind: "text", text: "After" }] }
        ]);
    });

    it("keeps a paragraph whole around a comment on its own line", () => {
        expect(blocks("one\n<!-- aside -->\ntwo")).toEqual([
            { kind: "paragraph", content: [{ kind: "text", text: "one two" }] }
        ]);
    });

    it("removes an inline comment and keeps the text around it", () => {
        expect(first("before <!-- hidden --> after")).toEqual({
            kind: "paragraph",
            content: [{ kind: "text", text: "before  after" }]
        });
    });

    it("hides the rest of the page after an unclosed comment", () => {
        expect(blocks("shown\n\n<!-- never closed\n\nhidden")).toEqual([
            { kind: "paragraph", content: [{ kind: "text", text: "shown" }] }
        ]);
    });

    it("leaves a comment inside nowiki alone", () => {
        expect(first("<nowiki><!-- shown --></nowiki>")).toEqual({
            kind: "paragraph",
            content: [{ kind: "nowiki", text: "<!-- shown -->" }]
        });
    });
});

describe("headings", () => {
    it("reads a level from the number of equals signs", () => {
        expect(first("== What it is ==")).toEqual({
            kind: "heading",
            level: 2,
            content: [{ kind: "text", text: "What it is" }]
        });
        expect(first("===== Deep =====")).toMatchObject({ level: 5 });
    });

    it("does not treat an unbalanced line as a heading", () => {
        expect(first("== not a heading")).toMatchObject({ kind: "paragraph" });
    });
});

describe("emphasis", () => {
    it("reads two, three and five apostrophes", () => {
        expect(first("''italic''")).toMatchObject({ content: [{ text: "italic", italic: true }] });
        expect(first("'''bold'''")).toMatchObject({ content: [{ text: "bold", bold: true }] });
        expect(first("'''''both'''''")).toMatchObject({ content: [{ text: "both", bold: true, italic: true }] });
    });

    it("leaves an apostrophe in prose alone", () => {
        expect(first("an apostrophe's apostrophe")).toEqual({
            kind: "paragraph",
            content: [{ kind: "text", text: "an apostrophe's apostrophe" }]
        });
    });

    it("treats emphasis as a toggle, so an unclosed run styles the rest of the line", () => {
        expect(first("plain '''bold to the end")).toEqual({
            kind: "paragraph",
            content: [
                { kind: "text", text: "plain " },
                { kind: "text", text: "bold to the end", bold: true }
            ]
        });
    });

    it("represents overlapping emphasis, which is not a tree", () => {
        // `'''a''b'''c''` — bold opens, italic opens, bold closes, italic closes.
        expect(first("'''a''b'''c''")).toMatchObject({
            content: [
                { text: "a", bold: true },
                { text: "b", bold: true, italic: true },
                { text: "c", italic: true }
            ]
        });
    });
});

describe("links", () => {
    it("reads a plain internal link", () => {
        expect(first("see [[Export pipeline]] for more")).toMatchObject({
            content: [
                { kind: "text", text: "see " },
                { kind: "link", target: "Export pipeline", label: [{ kind: "text", text: "Export pipeline" }] },
                { kind: "text", text: " for more" }
            ]
        });
    });

    it("reads a piped label and a section", () => {
        expect(first("[[Deployment runbook#Channels|the channels]]")).toMatchObject({
            content: [
                {
                    kind: "link",
                    target: "Deployment runbook",
                    section: "Channels",
                    label: [{ kind: "text", text: "the channels" }]
                }
            ]
        });
    });

    it("reads a link to a section of this page", () => {
        expect(first("[[#Channels|below]]")).toMatchObject({
            content: [{ kind: "link", target: "", section: "Channels" }]
        });
    });

    it("reads a colon-prefixed link as a link to that page, colon and all removed", () => {
        // `[[:Category:X]]` is how a wiki links *to* a category instead of filing itself under one,
        // and it is most of what a category page is made of. The colon is syntax: no wiki has a page
        // called ":Category:Software".
        expect(first("see [[:Category:Software]] and [[:Category:Platform|the platform pages]]")).toMatchObject({
            content: [
                { kind: "text", text: "see " },
                {
                    kind: "link",
                    target: "Category:Software",
                    label: [{ kind: "text", text: "Category:Software" }]
                },
                { kind: "text", text: " and " },
                {
                    kind: "link",
                    target: "Category:Platform",
                    label: [{ kind: "text", text: "the platform pages" }]
                }
            ]
        });
    });

    it("reads external links, labelled, bare and inside brackets", () => {
        expect(first("[https://example.test/x A label]")).toMatchObject({
            content: [{ kind: "external", href: "https://example.test/x", label: "A label" }]
        });
        expect(first("[https://example.test/x]")).toMatchObject({
            content: [{ kind: "external", href: "https://example.test/x", label: "https://example.test/x" }]
        });
        expect(first("go to https://example.test/x now")).toMatchObject({
            content: [
                { kind: "text", text: "go to " },
                { kind: "external", href: "https://example.test/x" },
                { kind: "text", text: " now" }
            ]
        });
    });

    it("joins an external label that wrapped onto the next line", () => {
        expect(first("[https://example.test/x A label\nover two lines]")).toMatchObject({
            content: [{ kind: "external", label: "A label over two lines" }]
        });
    });
});

describe("lists", () => {
    it("nests by prefix depth", () => {
        const list = first("* one\n* two\n** two a\n** two b\n* three") as ListBlock;
        expect(list.ordered).toBe(false);
        expect(list.items).toHaveLength(3);
        expect(list.items[1].child).toMatchObject({
            ordered: false,
            items: [{ content: [{ text: "two a" }] }, { content: [{ text: "two b" }] }]
        });
    });

    it("changes kind with the prefix, so `*#` is ordered inside bulleted", () => {
        const list = first("* one\n*# first\n*# second") as ListBlock;
        expect(list.items[0].child).toMatchObject({ ordered: true, items: [{}, {}] });
    });

    it("reads a numbered list three deep", () => {
        const list = first("# Collect\n# Render\n## Text\n### Excalidraw\n# Paginate") as ListBlock;
        expect(list.ordered).toBe(true);
        expect(list.items).toHaveLength(3);
        expect(list.items[1].child?.items[0].child?.items[0].content).toEqual([{ kind: "text", text: "Excalidraw" }]);
    });
});

describe("definition lists", () => {
    it("pairs a term with the details under it", () => {
        expect(first("; Collect\n: Walk the tree.\n; Render\n: One browser.")).toEqual({
            kind: "definitions",
            items: [
                { term: [{ kind: "text", text: "Collect" }], details: [[{ kind: "text", text: "Walk the tree." }]] },
                { term: [{ kind: "text", text: "Render" }], details: [[{ kind: "text", text: "One browser." }]] }
            ]
        });
    });

    it("reads the one-line form", () => {
        expect(first("; Term : The details")).toMatchObject({
            items: [{ term: [{ text: "Term" }], details: [[{ text: "The details" }]] }]
        });
    });

    it("treats a bare colon line as an indented quote", () => {
        expect(first(": just indented")).toEqual({
            kind: "quote",
            content: [{ kind: "text", text: "just indented" }]
        });
    });
});

describe("tables", () => {
    const table = `{| class="wikitable"
|+ A caption
! Stage !! Old !! align="right" | Cost
|-
| Collect || per container || align="right" | 0.4s
|-
| colspan="2" | '''Total''' || align="right" | 2.5s
|}`;

    it("reads the caption, the header row and the body", () => {
        const parsed = first(table) as Extract<Block, { kind: "table" }>;
        expect(parsed.caption).toEqual([{ kind: "text", text: "A caption" }]);
        expect(parsed.rows).toHaveLength(3);
        expect(parsed.rows[0].every((cell) => cell.header)).toBe(true);
        expect(parsed.rows[0][0].content).toEqual([{ kind: "text", text: "Stage" }]);
    });

    it("reads the attributes that change the layout", () => {
        const parsed = first(table) as Extract<Block, { kind: "table" }>;
        expect(parsed.rows[0][2]).toMatchObject({ align: "right", content: [{ text: "Cost" }] });
        expect(parsed.rows[2][0]).toMatchObject({ colspan: 2, content: [{ text: "Total", bold: true }] });
    });

    it("does not mistake a pipe in prose for a cell separator", () => {
        const parsed = first("{|\n| a | b\n|}") as Extract<Block, { kind: "table" }>;
        expect(parsed.rows[0][0].content).toEqual([{ kind: "text", text: "a | b" }]);
    });
});

describe("literal text", () => {
    it("keeps nowiki out of the parser", () => {
        expect(first("<nowiki>'''not bold''' and [[not a link]]</nowiki>")).toMatchObject({
            content: [{ kind: "nowiki", text: "'''not bold''' and [[not a link]]" }]
        });
    });

    it("keeps the spacing inside pre", () => {
        expect(first("<pre>\n  $ npm run check\n      indented\n</pre>")).toEqual({
            kind: "pre",
            text: "  $ npm run check\n      indented"
        });
    });

    it("reads the leading-space form of pre", () => {
        expect(first(" $ npm run check\n ✓ passed")).toEqual({
            kind: "pre",
            text: "$ npm run check\n✓ passed"
        });
    });

    it("reads a code span", () => {
        expect(first("announce in <code>#deploys</code>")).toMatchObject({
            content: [
                { kind: "text", text: "announce in " },
                { kind: "code", text: "#deploys" }
            ]
        });
    });
});

describe("the inline HTML core wikitext allows", () => {
    it("reads <strong> and <b> as bold", () => {
        // MediaWiki's own default main page opens with this, so it is not a corner case.
        expect(first("<strong>MediaWiki has been installed.</strong>")).toEqual({
            kind: "paragraph",
            content: [{ kind: "text", text: "MediaWiki has been installed.", bold: true }]
        });
        expect(first("a <b>bold</b> word")).toMatchObject({
            content: [{ text: "a " }, { text: "bold", bold: true }, { text: " word" }]
        });
    });

    it("reads <em> and <i> as italic, and closes them where they close", () => {
        expect(first("an <em>emphasised</em> word")).toMatchObject({
            content: [{ text: "an " }, { text: "emphasised", italic: true }, { text: " word" }]
        });
        expect(first("<i>both</i> and <b>kinds</b>")).toMatchObject({
            content: [{ text: "both", italic: true }, { text: " and " }, { text: "kinds", bold: true }]
        });
    });

    it("reads <br> as a break", () => {
        expect(first("one<br />two")).toMatchObject({
            content: [{ kind: "text", text: "one" }, { kind: "break" }, { kind: "text", text: "two" }]
        });
    });

    it("drops any other tag and keeps its text", () => {
        expect(first('<div class="x">kept</div>')).toEqual({
            kind: "paragraph",
            content: [{ kind: "text", text: "kept" }]
        });
    });

    it("leaves tags inside nowiki alone", () => {
        expect(first("<nowiki><b>not bold</b></nowiki>")).toMatchObject({
            content: [{ kind: "nowiki", text: "<b>not bold</b>" }]
        });
    });
});

describe("page-level constructs", () => {
    it("hoists categories out of the prose", () => {
        const ast = parseWikitext("Text.\n\n[[Category:Software]]\n[[Category:Internal]]");
        expect(ast.categories).toEqual(["Software", "Internal"]);
        expect(ast.blocks).toEqual([{ kind: "paragraph", content: [{ kind: "text", text: "Text." }] }]);
    });

    it("files a page under `[[Category:X]]` and links it under `[[:Category:X]]`", () => {
        const ast = parseWikitext("Text. See [[:Category:Platform]].\n\n[[Category:Software]]");
        // One colon apart, and the difference is the whole of what a category means on a wiki: the
        // second files this page, the first only points at the category's own page.
        expect(ast.categories).toEqual(["Software"]);
        expect(ast.blocks[0]).toMatchObject({
            content: [
                { kind: "text", text: "Text. See " },
                { kind: "link", target: "Category:Platform" },
                { kind: "text", text: "." }
            ]
        });
    });

    it("reads a redirect and nothing else", () => {
        expect(parseWikitext("#REDIRECT [[Note (software)]]")).toEqual({
            blocks: [],
            categories: [],
            redirectTo: "Note (software)"
        });
    });

    it("drops templates rather than printing their braces", () => {
        expect(first("Before {{Infobox|a={{nested|x}}|b=2}} after")).toEqual({
            kind: "paragraph",
            content: [{ kind: "text", text: "Before  after" }]
        });
    });

    it("reads a horizontal rule", () => {
        expect(first("----")).toEqual({ kind: "rule" });
    });

    it("joins wrapped lines into one paragraph and splits on a blank line", () => {
        expect(blocks("one\ntwo\n\nthree")).toEqual([
            { kind: "paragraph", content: [{ kind: "text", text: "one two" }] },
            { kind: "paragraph", content: [{ kind: "text", text: "three" }] }
        ]);
    });
});

describe("linkedPages", () => {
    it("finds targets everywhere they can hide", () => {
        const ast = parseWikitext(
            "See [[One]].\n\n* [[Two]]\n** [[Three]]\n\n; [[Four]]\n: [[Five]]\n\n{|\n| [[Six]]\n|}"
        );
        expect(linkedPages(ast).sort()).toEqual(["Five", "Four", "One", "Six", "Three", "Two"]);
    });

    it("fetches a file a table's caption embeds, as it follows a link there", () => {
        // The caption is drawn (markdown.ts), so a picture in it that the mirror never fetched was a
        // picture of nothing. Links in a caption were already followed; files were not.
        const ast = parseWikitext("{|\n|+ [[File:Map.png|The map]] and [[Legend]]\n| [[File:Cell.png]]\n|}");
        expect(embeddedFiles(ast).sort()).toEqual(["Cell.png", "Map.png"]);
        expect(linkedPages(ast)).toEqual(["Legend"]);
    });

    it("ignores external links and section-only links", () => {
        const ast = parseWikitext("[https://example.test x] and [[#Section|here]]");
        expect(linkedPages(ast)).toEqual([]);
    });
});
