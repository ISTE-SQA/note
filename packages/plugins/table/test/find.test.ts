import { findInGrid, isCellRange, type CellRange } from "../src/lib/find.js";
import { fillFromCells, readGrid, setHeaderRow } from "../src/lib/model.js";
import { LoroDoc } from "loro-crdt";
import { describe, expect, it } from "vitest";

/**
 * `Ctrl+F` inside a table (ADR 0059).
 *
 * What is worth testing here is not that substring matching works — it is that a hit says **which
 * cell**, because that is the whole reason this exists: the platform's index can only ever say "this
 * table matched", and a table is exactly the container where that sentence helps nobody.
 */

function gridOf(cells: string[][], headerRow = true) {
    const doc = new LoroDoc();
    fillFromCells(doc, cells);
    setHeaderRow(doc, headerRow);
    return readGrid(doc);
}

const container = { id: "t1", type: "table", icon: null };

function hits(cells: string[][], query: string, headerRow = true) {
    return [...findInGrid(gridOf(cells, headerRow), query, container)];
}

describe("finding inside a table", () => {
    it("names a hit by its column's heading and its row", () => {
        const found = hits(
            [
                ["Step", "Owner", "Duration"],
                ["Drain", "ops", "10m"],
                ["Migrate", "platform", "40m"]
            ],
            "platform"
        );

        expect(found).toHaveLength(1);
        // "Owner · row 2" is a place in a table somebody wrote; "row 2, column 2" is a place in a grid.
        expect(found[0]!.title).toBe("Owner · row 2");
        expect(found[0]!.snippet).toBe("<mark>platform</mark>");
        expect(found[0]!.locator).toEqual({ row: 2, column: 1, from: 0, to: 8 });
    });

    it("falls back to row and column where there is no header row", () => {
        const found = hits([["Drain", "ops"]], "ops", false);

        expect(found[0]!.title).toBe("Row 1, column 2");
    });

    it("says a hit in the heading is one", () => {
        const found = hits(
            [
                ["Owner", "Duration"],
                ["ops", "10m"]
            ],
            "Owner"
        );

        expect(found[0]!.title).toBe("Column heading");
        expect(found[0]!.locator).toMatchObject({ row: 0, column: 0 });
    });

    it("finds every occurrence in one cell, as separate rows", () => {
        const found = hits([["Notes"], ["ops and ops again"]], "ops");

        // Two matches in one cell are two places to go. A list keyed by the cell would show one row
        // and send the caret to the first match whichever was clicked.
        expect(found).toHaveLength(2);
        expect(found.map((hit) => hit.locator)).toEqual([
            { row: 1, column: 0, from: 0, to: 3 },
            { row: 1, column: 0, from: 8, to: 11 }
        ]);
        expect(new Set(found.map((hit) => hit.id)).size).toBe(2);
    });

    it("matches without regard to case, and quotes around the match", () => {
        const found = hits([["Step"], ["Roll BACK the replica first"]], "back");

        expect(found[0]!.snippet).toBe("Roll <mark>BACK</mark> the replica first");
    });

    it("reads the grid in reading order", () => {
        const found = hits(
            [
                ["a", "b"],
                ["x1", "x2"],
                ["x3", "x4"]
            ],
            "x",
            false
        );

        expect(found.map((hit) => hit.locator as CellRange).map((at) => `${at.row}-${at.column}`)).toEqual([
            "1-0",
            "1-1",
            "2-0",
            "2-1"
        ]);
    });

    it("has nothing to say about an empty query", () => {
        expect(hits([["a"]], "")).toEqual([]);
    });

    it("escapes a cell that contains markup, and marks only the match", () => {
        // A cell is a textarea, so its text is whatever somebody typed — including a tag. `<mark>` is
        // the only markup a snippet may carry.
        const found = hits([["Notes"], ["use <script> for the deploy"]], "deploy");

        expect(found[0]!.snippet).toBe("use &lt;script&gt; for the <mark>deploy</mark>");
    });

    it("recognises its own locator and nothing else", () => {
        expect(isCellRange({ row: 1, column: 2, from: 0, to: 3 })).toBe(true);
        // A document's range, which arrives here when a panel attached to something else is revealing.
        expect(isCellRange({ from: 0, to: 3 })).toBe(false);
        expect(isCellRange(undefined)).toBe(false);
    });
});
