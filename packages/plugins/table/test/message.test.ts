import { fillFromCells, gridToHtml, gridToPlainText, readGrid, setColumnWidths } from "../src/lib/model.js";
import { LoroDoc } from "loro-crdt";
import { describe, expect, it } from "vitest";

/**
 * A table written into the body of a mail (ADR 0165).
 *
 * What goes out is markup somebody else's client draws, so the tests are about the two ways that goes
 * wrong: a cell's text read as markup, and a layout that depends on a stylesheet the client stripped.
 */

function gridOf(cells: string[][], options: { headerRow?: boolean } = {}) {
    const doc = new LoroDoc();
    fillFromCells(doc, cells, options);
    return { doc, grid: readGrid(doc) };
}

describe("a table in a mail", () => {
    it("puts the header row in a thead and the rest in the body, styled inline", () => {
        const { grid } = gridOf([
            ["Name", "Qty"],
            ["Apples", "3"]
        ]);
        const html = gridToHtml(grid);
        expect(html).toMatch(/^<table style="border-collapse:collapse[^"]*">/);
        expect(html).toMatch(/<thead><tr><th style="[^"]*">Name<\/th><th style="[^"]*">Qty<\/th><\/tr><\/thead>/);
        expect(html).toMatch(/<tbody><tr><td style="[^"]*">Apples<\/td><td style="[^"]*">3<\/td><\/tr><\/tbody>/);
        expect(html).not.toContain("class=");
    });

    it("has no thead when the table has no header row", () => {
        const { grid } = gridOf([["a", "b"]], { headerRow: false });
        expect(gridToHtml(grid)).not.toContain("<thead>");
        expect(gridToHtml(grid)).toContain("<td");
    });

    it("never reads a cell's text as markup, and keeps its line breaks", () => {
        const { grid } = gridOf([["h"], ['<img src=x onerror="1"> & co\nsecond line']]);
        const html = gridToHtml(grid);
        expect(html).toContain("&lt;img src=x onerror=&quot;1&quot;&gt; &amp; co<br>second line");
        expect(html).not.toContain("<img");
    });

    it("carries the column shares somebody arranged", () => {
        const { doc } = gridOf([["a", "b"]]);
        const grid = readGrid(doc);
        setColumnWidths(doc, { [grid.columns[0]!.id]: 30, [grid.columns[1]!.id]: 70 });
        expect(gridToHtml(readGrid(doc))).toContain(
            '<colgroup><col style="width:30%"><col style="width:70%"></colgroup>'
        );
    });

    it("is a line per row with bars between cells in the plain-text body", () => {
        const { grid } = gridOf([
            ["Name", "Qty"],
            ["Apples", "3\nor 4"]
        ]);
        expect(gridToPlainText(grid)).toBe("Name | Qty\nApples | 3 or 4");
    });
});
