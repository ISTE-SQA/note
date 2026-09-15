import { describe, expect, it } from "vitest";
import { toAst } from "../src/ast.js";
import { astToHtml, htmlToMarkdown } from "../src/html.js";

const ID = "0192f8a1-2b3c-7def-8123-456789abcdef";

function html(source: string): string {
    return astToHtml(toAst(source));
}

describe("astToHtml", () => {
    it("renders the block kinds", () => {
        expect(html("# Title")).toBe("<h1>Title</h1>");
        expect(html("Body.")).toBe("<p>Body.</p>");
        expect(html("---")).toBe("<hr>");
        expect(html("> quoted")).toBe("<blockquote><p>quoted</p></blockquote>");
        expect(html("- a\n- b")).toBe("<ul>\n<li>a</li>\n<li>b</li>\n</ul>");
        expect(html("3. a")).toBe('<ol start="3">\n<li>a</li>\n</ol>');
        expect(html("```ts\nx\n```")).toBe('<pre><code class="language-ts">x</code></pre>');
    });

    it("renders the inline kinds", () => {
        expect(html("**a** *b* ~~c~~ `d`")).toBe("<p><strong>a</strong> <em>b</em> <s>c</s> <code>d</code></p>");
        expect(html('[t](https://x.dev "T")')).toBe('<p><a href="https://x.dev" title="T">t</a></p>');
        expect(html("![a](b.png)")).toBe('<p><img src="b.png" alt="a"></p>');
        expect(html("a\\\nb")).toBe("<p>a<br>b</p>");
        // A plain newline — Shift-Enter in a message box — is a line in a mail body too, not a space.
        expect(html("a\nb")).toBe("<p>a<br>b</p>");
        expect(html("> q1\n> q2")).toBe("<blockquote><p>q1<br>q2</p></blockquote>");
        expect(html("- a\n  still a")).toBe("<ul>\n<li>a<br>still a</li>\n</ul>");
        expect(html("Heading\n=======")).toBe("<h1>Heading</h1>");
    });

    it("renders task list items as checkboxes", () => {
        expect(html("- [x] done")).toBe('<ul>\n<li><input type="checkbox" disabled checked> done</li>\n</ul>');
        expect(html("- [ ] todo")).toBe('<ul>\n<li><input type="checkbox" disabled> todo</li>\n</ul>');
    });

    it("renders pipe syntax as the paragraph it is — nothing here knows about tables", () => {
        expect(html("| a | b |\n| :- | -: |")).toBe("<p>| a | b |<br>| :- | -: |</p>");
    });

    it("renders an embed as an attributed span that another editor can carry", () => {
        expect(html(`x !embed[${ID}]{mode=link} y`)).toBe(
            `<p>x <span data-note-embed="${ID}" data-note-mode="link"></span> y</p>`
        );
        expect(html(`!embed[${ID}]`)).toBe(`<p><span data-note-embed="${ID}" data-note-mode="embed"></span></p>`);
    });

    it("escapes text and attributes", () => {
        expect(html("a < b & c > d")).toBe("<p>a &lt; b &amp; c &gt; d</p>");
        expect(html("`<script>`")).toBe("<p><code>&lt;script&gt;</code></p>");
        expect(html('[t](https://x.dev/?a="b"&c)')).toBe('<p><a href="https://x.dev/?a=&quot;b&quot;&amp;c">t</a></p>');
    });
});

describe("htmlToMarkdown on a realistic paste", () => {
    const PASTED = `<!DOCTYPE html><html><head><title>Article</title><style>p{color:red}</style></head><body>
<div class="mw-parser-output">
  <p>The <b>Lorem ipsum</b> is a <a href="/wiki/Filler_text" title="Filler text">filler text</a>
     commonly used<sup class="reference"><a href="#cite_note-1">[1]</a></sup> in publishing.</p>
  <h2><span class="mw-headline" id="History">History</span></h2>
  <ul>
    <li>First point
      <ul><li>Nested point</li><li>Another <i>nested</i> one</li></ul>
    </li>
    <li>Second point</li>
  </ul>
  <table class="wikitable">
    <thead><tr><th>Year</th><th style="text-align:right">Value</th></tr></thead>
    <tbody>
      <tr><td>1990</td><td style="text-align:right">1.5</td></tr>
      <tr><td>2000</td><td style="text-align:right">2.5</td></tr>
    </tbody>
  </table>
  <blockquote><p>A quotation.</p></blockquote>
  <pre><code class="language-python">def f():
    return 1
</code></pre>
  <hr>
  <p>Trailing &amp; entity &#8212; done.</p>
</div>
</body></html>`;

    const markdown = htmlToMarkdown(PASTED);

    it("keeps the prose, its formatting and its links", () => {
        expect(markdown).toContain('The **Lorem ipsum** is a [filler text](/wiki/Filler_text "Filler text")');
        expect(markdown).toContain("in publishing.");
    });

    it("keeps headings, quotes, rules and code with its language", () => {
        expect(markdown).toContain("## History");
        expect(markdown).toContain("> A quotation.");
        expect(markdown).toContain("\n---");
        expect(markdown).toContain("```python\ndef f():\n    return 1\n```");
    });

    it("keeps nested lists as nested lists", () => {
        const ast = toAst(markdown);
        const list = ast.blocks.find((block) => block.kind === "list")!;
        expect(list.kind === "list" && list.items[0]!.children.map((child) => child.kind)).toEqual([
            "paragraph",
            "list"
        ]);
    });

    /**
     * The one place pipe syntax is still written. It is an import format: `table-import.ts` reads
     * this out of the document and replaces it with a real table container, so losing it here would
     * lose a pasted table outright.
     */
    it("writes the table as pipe syntax for the importer to pick up", () => {
        expect(markdown).toContain("| Year | Value |");
        expect(markdown).toContain("| 1990 | 1.5 |");
        expect(markdown).toContain("| 2000 | 2.5 |");
    });

    it("drops the head, the styles and the scripts", () => {
        expect(markdown).not.toContain("color:red");
        expect(markdown).not.toContain("Article");
    });

    it("decodes entities", () => {
        expect(markdown).toContain("Trailing & entity — done.");
    });
});

describe("htmlToMarkdown tolerance", () => {
    it("never throws, whatever it is given", () => {
        const inputs = [
            "",
            "   ",
            "<<<>>>",
            "a < b",
            "<p",
            "<p>unclosed <b>bold <i>italic</p>",
            "</p></div></b>",
            "<ul><li>a<li>b</ul>",
            "<table><tr><td>x<td>y</table>",
            "<div><div><div>deep",
            "<!-- comment only -->",
            "<img>",
            "<a href>text</a>",
            "<p>&notanentity; &#xZZ; &#999999999;</p>",
            "<script>alert('<p>')</script>after"
        ];
        for (const input of inputs) {
            expect(() => htmlToMarkdown(input)).not.toThrow();
        }
    });

    it("closes what the paste left open", () => {
        expect(htmlToMarkdown("<p>unclosed <b>bold <i>italic</p>")).toBe("unclosed **bold *italic***");
        expect(htmlToMarkdown("<ul><li>a<li>b</ul>")).toBe("- a\n- b");
        // A newline is already a line, so a `<br>` needs no backslash — and a trailing one leaves none behind.
        expect(htmlToMarkdown("<p>one<br>two<br></p>")).toBe("one\ntwo");
        expect(htmlToMarkdown("<table><tr><th>a<br>b</th></tr><tr><td>c</td></tr></table>")).toBe(
            "| a b |\n| --- |\n| c |"
        );
    });

    it("keeps the text of tags it does not know", () => {
        expect(htmlToMarkdown("<article><custom-thing>kept</custom-thing></article>")).toBe("kept");
        expect(htmlToMarkdown("<span>a</span><span>b</span>")).toBe("ab");
    });

    it("drops script and style content", () => {
        expect(htmlToMarkdown("<script>alert(1)</script>after")).toBe("after");
        expect(htmlToMarkdown("<style>p{}</style>after")).toBe("after");
    });

    it("reads our embed spans back", () => {
        expect(htmlToMarkdown(`<p>x <span data-note-embed="${ID}" data-note-mode="link"></span></p>`)).toBe(
            `x !embed[${ID}]{mode=link}`
        );
        expect(htmlToMarkdown(`<p><span data-note-embed="${ID}"></span></p>`)).toBe(`!embed[${ID}]{mode=embed}`);
    });

    it("reads a block embed back as the reference, not as what it rendered to", () => {
        // What a copy out of rendered markdown carries: the wrapper `EmbedHost` draws, with the
        // picture the file plugin put inside it. The reference is the element's, not the picture's,
        // and the `blob:` URL means nothing in the document this is being pasted into.
        expect(
            htmlToMarkdown(`<div class="note-embed" data-note-embed="${ID}"><img src="blob:http://x/1"></div>`)
        ).toBe(`!embed[${ID}]{mode=embed}`);
    });

    it("treats a span claiming an id we cannot use as an ordinary span", () => {
        expect(htmlToMarkdown('<p><span data-note-embed="../secret">text</span></p>')).toBe("text");
    });

    it("escapes text that would otherwise become markup", () => {
        expect(htmlToMarkdown("<p>- not a list</p>")).toBe("\\- not a list");
        expect(htmlToMarkdown("<p># not a heading</p>")).toBe("\\# not a heading");
        expect(htmlToMarkdown("<p>1. not a list</p>")).toBe("1\\. not a list");
        expect(htmlToMarkdown("<p>a * b _ c ` d</p>")).toBe("a \\* b \\_ c \\` d");
    });

    it("reads task lists written the way github writes them", () => {
        const markdown = htmlToMarkdown(
            '<ul><li><input type="checkbox" checked disabled> done</li><li><input type="checkbox"> todo</li></ul>'
        );
        expect(markdown).toBe("- [x] done\n- [ ] todo");
    });
});
