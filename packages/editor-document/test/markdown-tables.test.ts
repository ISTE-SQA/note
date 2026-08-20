// @vitest-environment jsdom
import { renderMarkdown } from "../src/render/nodes";
import { createApp, h } from "vue";
import { describe, expect, it } from "vitest";

/**
 * Pipe tables, drawn (`render/nodes.ts`).
 *
 * The reason this surface exists at all is the agent (§8.1): a model answers "compare these three"
 * with a markdown table, that answer is stored as text, and a table is a container in this product —
 * so there is nothing to convert it into and nobody to do the converting. Before this it rendered as
 * one paragraph of pipes, which is what the user reported.
 *
 * The two properties worth holding onto are that a table is drawn *and* that the prose around it is
 * still ordinary markdown, in order. Everything else here is one of those two.
 */

function html(source: string, options: { tables?: boolean } = { tables: true }): string {
    const host = document.createElement("div");
    document.body.append(host);
    const app = createApp({ render: () => h("div", renderMarkdown(source, options)) });
    app.mount(host);
    const rendered = host.innerHTML;
    app.unmount();
    host.remove();
    return rendered;
}

describe("renderMarkdown with tables", () => {
    it("draws a table", () => {
        const rendered = html("| Fruit | Colour |\n| --- | --- |\n| Apple | Red |");
        expect(rendered).toContain("<table>");
        expect(rendered).toContain("<th>Fruit</th>");
        expect(rendered).toContain("<td>Apple</td>");
        // And not as the paragraph of pipes it used to be.
        expect(rendered).not.toContain("| Fruit |");
    });

    it("keeps the prose around it, in order", () => {
        const rendered = html("Here they are:\n\n| a |\n| - |\n| 1 |\n\nAnd that is all.");
        expect(rendered.indexOf("Here they are")).toBeLessThan(rendered.indexOf("<table>"));
        expect(rendered.indexOf("<table>")).toBeLessThan(rendered.indexOf("And that is all"));
    });

    it("renders a cell's markdown rather than printing it", () => {
        const rendered = html("| what |\n| --- |\n| **bold** and `code` |");
        expect(rendered).toContain("<strong>bold</strong>");
        expect(rendered).toContain("<code>code</code>");
    });

    it("does not wrap a one-paragraph cell in a paragraph", () => {
        // A `<p>` inside a `<td>` is a margin inside a table cell, which is the difference between a
        // table and a stack of boxes.
        expect(html("| a |\n| - |\n| plain |")).not.toContain("<td><p>");
    });

    it("carries the delimiter row's alignment", () => {
        const rendered = html("| l | c | r |\n| :-- | :-: | --: |\n| 1 | 2 | 3 |");
        expect(rendered).toContain('class="note-align-center"');
        expect(rendered).toContain('class="note-align-right"');
    });

    it("draws every table in an answer, not only the first", () => {
        const rendered = html("| a |\n| - |\n| 1 |\n\nthen\n\n| b |\n| - |\n| 2 |");
        expect(rendered.match(/<table>/g)).toHaveLength(2);
    });

    it("leaves the pipes alone where tables are off, which is every document", () => {
        // A document's table is a container, and the importer converts the pipes into one. Drawing a
        // grid here would be the product showing two different things called a table.
        const rendered = html("| a | b |\n| - | - |\n| 1 | 2 |", {});
        expect(rendered).not.toContain("<table>");
        expect(rendered).toContain("| a | b |");
    });

    it("costs nothing when there is no table", () => {
        expect(html("just a paragraph with a | pipe in it")).toContain("<p>just a paragraph with a | pipe in it</p>");
    });
});
