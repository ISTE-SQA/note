import { toMarkdown, type MarkdownOptions } from "../service/markdown.js";
import { parseWikitext } from "../service/wikitext.js";
import { describe, expect, it } from "vitest";

/**
 * The translation is the mirror's real work (§7.8), so these are about what a page *becomes*: what
 * the platform will derive sections from, index, hand to the agent, and paste into somebody's
 * document. A round trip through here is the only thing standing between wikitext and all of that.
 */

const options: MarkdownOptions = {
    pageUrl: (title) => `https://wiki.test/index.php/${encodeURIComponent(title.replace(/ /g, "_"))}`,
    selfUrl: "https://wiki.test/index.php/Here",
    fileUrl: (name) => `https://wiki.test/index.php/File:${name}`
};

function markdown(source: string, extra: Partial<MarkdownOptions> = {}): string {
    return toMarkdown(parseWikitext(source), { ...options, ...extra }).trimEnd();
}

describe("wikitext as markdown", () => {
    it("keeps a section at the level the wiki wrote it", () => {
        // The page's own title is the container's, not an `<h1>` in the text, so `==` stays `##` —
        // shifting the levels would put the outline the platform derives out of step with the wiki's.
        expect(markdown("== Stages ==\n\n=== Collect ===")).toBe("## Stages\n\n### Collect");
    });

    it("carries emphasis over, including the five-apostrophe both", () => {
        expect(markdown("'''bold''' and ''italic'' and '''''both'''''")).toBe("**bold** and *italic* and ***both***");
    });

    it("leaves the space outside the emphasis, because markdown will not take it inside", () => {
        expect(markdown("a '''bold ''' b")).toBe("a **bold** b");
    });

    it("points an internal link at the wiki, which is where the page is written", () => {
        expect(markdown("See [[Export pipeline|the pipeline]].")).toBe(
            "See [the pipeline](https://wiki.test/index.php/Export_pipeline)."
        );
    });

    it("sends a section link to a section of this page", () => {
        expect(markdown("[[#Channels|the channels below]]")).toBe(
            "[the channels below](https://wiki.test/index.php/Here#Channels)"
        );
    });

    it("nests a list by the width of the marker above it", () => {
        expect(markdown("* one\n** deeper\n* two")).toBe("- one\n  - deeper\n- two");
        expect(markdown("# one\n## deeper")).toBe("1. one\n   1. deeper");
    });

    it("turns a definition list into bullets, because markdown has no <dl>", () => {
        // And because a heading per term would put every term in the page's outline as a section.
        expect(markdown("; Collect\n: Walk the tree.\n; Render\n: One browser.")).toBe(
            "- **Collect** — Walk the tree.\n- **Render** — One browser."
        );
    });

    it("fences a pre block rather than indenting it, so the indentation inside survives", () => {
        expect(markdown("<pre>\n  $ npm run check\n    indented\n</pre>")).toBe(
            "```\n  $ npm run check\n    indented\n```"
        );
    });

    it("writes a table as pipe rows, which is what a document turns into a table", () => {
        const table = markdown(
            '{|\n|+ A caption\n! Stage !! align="right" | Cost\n|-\n| Collect || align="right" | 0.4s\n|}'
        );
        expect(table).toBe("*A caption*\n\n| Stage | Cost |\n| --- | ---: |\n| Collect | 0.4s |");
    });

    it("spreads a spanned cell across the columns it was covering", () => {
        // Markdown has no colspan. The row keeps its width, which is what keeps it a row.
        expect(markdown('{|\n! a !! b !! c\n|-\n| colspan="2" | wide || end\n|}')).toBe(
            "| a | b | c |\n| --- | --- | --- |\n| wide |  | end |"
        );
    });

    it("gives a table that opens with data an empty header rather than promoting the first row", () => {
        expect(markdown("{|\n| a || b\n|}")).toBe("|  |  |\n| --- | --- |\n| a | b |");
    });

    it("escapes what wikitext meant literally and markdown would read as markup", () => {
        // The apostrophes are left alone: they are markup in wikitext and nothing at all in markdown.
        expect(markdown("<nowiki>'''this is not bold''' and [[not a link]]</nowiki>")).toBe(
            "'''this is not bold''' and \\[\\[not a link\\]\\]"
        );
    });

    it("escapes a pipe in a cell, which would otherwise end the cell early", () => {
        expect(markdown("{|\n| a | b\n|}")).toBe("|  |\n| --- |\n| a \\| b |");
    });

    it("says where a redirect goes, for the one that is read rather than followed", () => {
        expect(markdown("#REDIRECT [[Note (software)]]")).toBe(
            "Redirect to [Note (software)](https://wiki.test/index.php/Note_(software))"
        );
    });
});

describe("file embeds", () => {
    const page = "[[File:Diagram.png|thumb|right|200px|How it fits together]]";

    it("embeds the container the mirror stored, with the caption under it", () => {
        expect(markdown(page, { fileEmbed: () => "01234567-89ab" })).toBe(
            "!embed[01234567-89ab]{mode=embed}\n\n*How it fits together*"
        );
    });

    it("links to the wiki when there is no container — a picture nobody can see is not an embed", () => {
        expect(markdown(page)).toBe(
            "[Diagram.png](https://wiki.test/index.php/File:Diagram.png)\n\n*How it fits together*"
        );
    });

    it("reads the caption past MediaWiki's layout words", () => {
        expect(markdown("[[File:D.png|frameless|upright=1.5]]", { fileEmbed: () => "x" })).toBe(
            "!embed[x]{mode=embed}"
        );
    });
});
