import {
    addColumn,
    addRow,
    cellKey,
    cellText,
    fillFromCells,
    initialise,
    pasteCells,
    readGrid,
    settleBirths,
    setCellText
} from "../src/lib/model.js";
import { pastedGrid } from "../src/lib/pasted-grid.js";
import { LoroDoc } from "loro-crdt";
import { describe, expect, it } from "vitest";

/**
 * A markdown table pasted into Note, both ways it can arrive (2026-11-24).
 *
 * Reported as a 5 × 7 table with the pasted grid in its bottom-right corner and every other cell
 * empty. That is not a paste offset by anything: it is a 3 × 3 scaffold (`initialise`, drawn by a view
 * that opened the new table before its content reached it) merged with the 2 × 4 fill the importer
 * sent, two sets of list inserts interleaved by the CRDT.
 */

const SAVINGS = [
    "| Month    | Savings |",
    "| -------- | ------- |",
    "| January  | $250    |",
    "| February | $80     |",
    "| March    | $420    |"
].join("\n");

const SAVINGS_CELLS = [
    ["Month", "Savings"],
    ["January", "$250"],
    ["February", "$80"],
    ["March", "$420"]
];

/** The grid as rows of cell text, `.` for an empty cell — what the screenshot shows. */
function picture(doc: LoroDoc): string[][] {
    const grid = readGrid(doc);
    return grid.rows.map((row) =>
        grid.columns.map((column) => cellText(grid.cells[cellKey(row.id, column.id)]) || ".")
    );
}

/** A filled table on one peer and a view's scaffold on another, merged — in either peer order. */
function raced(serverPeer: bigint, viewPeer: bigint): { server: LoroDoc; view: LoroDoc } {
    const server = new LoroDoc();
    server.setPeerId(serverPeer);
    fillFromCells(server, pastedGrid(SAVINGS)!);
    const view = new LoroDoc();
    view.setPeerId(viewPeer);
    initialise(view);
    view.import(server.export({ mode: "update" }));
    return { server, view };
}

describe("a pasted table that a view scaffolded at the same time", () => {
    it("reproduces the report: five by seven, the paste in the bottom-right corner", () => {
        const { view } = raced(2n, 1n);
        expect(picture(view)).toEqual([
            [".", ".", ".", ".", "."],
            [".", ".", ".", ".", "."],
            [".", ".", ".", ".", "."],
            [".", ".", ".", "Month", "Savings"],
            [".", ".", ".", "January", "$250"],
            [".", ".", ".", "February", "$80"],
            [".", ".", ".", "March", "$420"]
        ]);
    });

    it("settles to the pasted grid alone, whichever peer sorts first", () => {
        for (const [serverPeer, viewPeer] of [
            [1n, 2n],
            [2n, 1n]
        ] as const) {
            const { view } = raced(serverPeer, viewPeer);
            expect(settleBirths(view)).toBe(true);
            expect(picture(view)).toEqual(SAVINGS_CELLS);
            expect(readGrid(view).headerRow).toBe(true);
            expect(settleBirths(view), "a second pass has nothing to do").toBe(false);
        }
    });

    it("converges when both peers repair the merge at once", () => {
        const { server, view } = raced(1n, 2n);
        server.import(view.export({ mode: "update" }));
        settleBirths(server);
        settleBirths(view);
        server.import(view.export({ mode: "update" }));
        view.import(server.export({ mode: "update" }));
        expect(picture(server)).toEqual(SAVINGS_CELLS);
        expect(picture(view)).toEqual(SAVINGS_CELLS);
        expect(Object.keys(readGrid(view).cells).every((key) => !key.includes("undefined"))).toBe(true);
    });

    it("keeps a scaffold row and column somebody already typed into", () => {
        const { view } = raced(2n, 1n);
        const grid = readGrid(view);
        setCellText(view, grid.rows[0]!.id, grid.columns[0]!.id, null, "mine");
        settleBirths(view);
        const after = picture(view);
        expect(after).toHaveLength(5);
        expect(after[0]).toEqual(["mine", ".", "."]);
        expect(after.slice(1).map((row) => row.slice(1))).toEqual(SAVINGS_CELLS);
    });

    it("keeps one of two blank grids drawn by two windows at once", () => {
        const a = new LoroDoc();
        a.setPeerId(1n);
        initialise(a);
        const b = new LoroDoc();
        b.setPeerId(2n);
        initialise(b);
        a.import(b.export({ mode: "update" }));
        b.import(a.export({ mode: "update" }));
        expect(readGrid(a).columns).toHaveLength(6);
        settleBirths(a);
        settleBirths(b);
        a.import(b.export({ mode: "update" }));
        b.import(a.export({ mode: "update" }));
        expect(readGrid(a).columns).toHaveLength(3);
        expect(readGrid(a).rows).toHaveLength(3);
        expect(readGrid(b)).toEqual(readGrid(a));
    });

    it("never touches a table that was only born once", () => {
        expect(settleBirths(new LoroDoc())).toBe(false);
        // A row added by hand carries no birth, so an empty one beside an empty scaffold is left alone.
        const doc = new LoroDoc();
        initialise(doc);
        addRow(doc);
        addColumn(doc);
        expect(settleBirths(doc)).toBe(false);
        expect(picture(doc)).toHaveLength(4);
        const plain = new LoroDoc();
        fillFromCells(plain, SAVINGS_CELLS);
        expect(settleBirths(plain)).toBe(false);
        expect(picture(plain)).toEqual(SAVINGS_CELLS);
    });
});

describe("a markdown table pasted into a cell", () => {
    it("is read as a header and rows, the delimiter dropped", () => {
        expect(pastedGrid(SAVINGS)).toEqual(SAVINGS_CELLS);
        expect(pastedGrid(SAVINGS.replace(/\n/g, "\r\n") + "\r\n")).toEqual(SAVINGS_CELLS);
    });

    it("is the editor's when it is not a table, or not only one", () => {
        expect(pastedGrid("January | $250")).toBeNull();
        expect(pastedGrid(`Savings so far:\n\n${SAVINGS}`)).toBeNull();
        expect(pastedGrid("")).toBeNull();
    });

    it("lands on the focused cell and grows the table only as far as it runs past the edge", () => {
        const doc = new LoroDoc();
        initialise(doc);
        const grid = readGrid(doc);
        setCellText(doc, grid.rows[0]!.id, grid.columns[0]!.id, null, "kept");
        setCellText(doc, grid.rows[1]!.id, grid.columns[1]!.id, null, "replaced");

        expect(pasteCells(doc, { rowId: grid.rows[1]!.id, columnId: grid.columns[1]!.id }, SAVINGS_CELLS)).toBe(true);
        expect(picture(doc)).toEqual([
            ["kept", ".", "."],
            [".", "Month", "Savings"],
            [".", "January", "$250"],
            [".", "February", "$80"],
            [".", "March", "$420"]
        ]);
    });

    it("fills a new table from its first cell without growing it sideways", () => {
        const doc = new LoroDoc();
        initialise(doc);
        const grid = readGrid(doc);
        pasteCells(doc, { rowId: grid.rows[0]!.id, columnId: grid.columns[0]!.id }, SAVINGS_CELLS);
        expect(picture(doc)).toEqual([
            ["Month", "Savings", "."],
            ["January", "$250", "."],
            ["February", "$80", "."],
            ["March", "$420", "."]
        ]);
    });

    it("does nothing when the cell is gone", () => {
        const doc = new LoroDoc();
        initialise(doc);
        expect(pasteCells(doc, { rowId: "gone", columnId: "gone" }, SAVINGS_CELLS)).toBe(false);
        expect(readGrid(doc).rows).toHaveLength(3);
    });
});
