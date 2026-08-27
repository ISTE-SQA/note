import {
    addColumn,
    addRow,
    cellKey,
    cellTextContainer,
    clearColumnWidths,
    clearGrid,
    fillFromCells,
    initialise,
    readGrid,
    removeColumn,
    removeRow,
    setCellText,
    setColumnWidths
} from "../src/lib/model.js";
import { LoroDoc } from "loro-crdt";
import { describe, expect, it } from "vitest";

/**
 * The `table@1` schema.
 *
 * Two things are worth a test rather than a reading. The first is that content survives *untouched* —
 * that is the whole promise of a table stopping being markdown, and a stray trim or escape anywhere
 * in the write path would break it silently. The second is that structural edits keep the grid
 * rectangular and take their cells with them, because a leaked cell is invisible until it reappears.
 */

function docWith(cells: string[][]): LoroDoc {
    const doc = new LoroDoc();
    fillFromCells(doc, cells);
    return doc;
}

function value(doc: LoroDoc, row: number, column: number): string {
    const grid = readGrid(doc);
    const blocks = grid.cells[cellKey(grid.rows[row]!.id, grid.columns[column]!.id)] ?? [];
    const text = blocks.find((block) => block.kind === "text");
    return text?.kind === "text" ? text.text : "";
}

describe("the table model", () => {
    it("fills a grid from strings", () => {
        const grid = readGrid(
            docWith([
                ["a", "b"],
                ["c", "d"]
            ])
        );
        expect(grid.rows).toHaveLength(2);
        expect(grid.columns).toHaveLength(2);
    });

    it("stores content nobody has to escape", () => {
        // Every one of these is either impossible or requires an escape in a markdown table.
        const awkward = "a | b\nsecond line\t\\| **not bold** `x` 😀";
        const doc = docWith([[awkward]]);
        expect(value(doc, 0, 0)).toBe(awkward);
    });

    it("pads a ragged import to the widest row", () => {
        const grid = readGrid(docWith([["a"], ["b", "c", "d"]]));
        expect(grid.columns).toHaveLength(3);
        expect(grid.rows).toHaveLength(2);
    });

    it("edits one cell without touching its neighbours", () => {
        const doc = docWith([
            ["a", "b"],
            ["c", "d"]
        ]);
        const grid = readGrid(doc);
        setCellText(doc, grid.rows[0]!.id, grid.columns[0]!.id, null, "changed");
        expect(value(doc, 0, 0)).toBe("changed");
        expect(value(doc, 0, 1)).toBe("b");
        expect(value(doc, 1, 0)).toBe("c");
    });

    it("keeps a concurrent edit to another cell", () => {
        // The reason `setCellText` diffs rather than replacing: two peers, two cells, one merge.
        const a = docWith([["one", "two"]]);
        const b = new LoroDoc();
        b.import(a.export({ mode: "snapshot" }));

        const grid = readGrid(a);
        setCellText(a, grid.rows[0]!.id, grid.columns[0]!.id, null, "one edited");
        setCellText(b, grid.rows[0]!.id, grid.columns[1]!.id, null, "two edited");

        a.import(b.export({ mode: "update" }));
        b.import(a.export({ mode: "update" }));
        expect(value(a, 0, 0)).toBe("one edited");
        expect(value(a, 0, 1)).toBe("two edited");
    });

    it("merges two people typing in the same cell", () => {
        const a = docWith([["start"]]);
        const b = new LoroDoc();
        b.import(a.export({ mode: "snapshot" }));
        const grid = readGrid(a);
        const cell = { row: grid.rows[0]!.id, column: grid.columns[0]!.id };

        // Each appends at its own end. A wholesale replace would lose one of them.
        setCellText(a, cell.row, cell.column, null, "start A");
        setCellText(b, cell.row, cell.column, null, "B start");
        a.import(b.export({ mode: "update" }));

        const merged = value(a, 0, 0);
        expect(merged).toContain("A");
        expect(merged).toContain("B");
    });

    it("takes the cells with a deleted row", () => {
        const doc = docWith([
            ["a", "b"],
            ["c", "d"]
        ]);
        const before = readGrid(doc);
        removeRow(doc, before.rows[0]!.id);
        const after = readGrid(doc);
        expect(after.rows).toHaveLength(1);
        expect(Object.keys(after.cells)).toHaveLength(2);
        expect(value(doc, 0, 0)).toBe("c");
    });

    it("takes the cells with a deleted column", () => {
        const doc = docWith([
            ["a", "b"],
            ["c", "d"]
        ]);
        const before = readGrid(doc);
        removeColumn(doc, before.columns[0]!.id);
        const after = readGrid(doc);
        expect(after.columns).toHaveLength(1);
        expect(Object.keys(after.cells)).toHaveLength(2);
        expect(value(doc, 0, 0)).toBe("b");
    });

    it("keeps every cell addressed when a column is inserted in the middle", () => {
        const doc = docWith([
            ["a", "b"],
            ["c", "d"]
        ]);
        addColumn(doc, 1);
        expect(readGrid(doc).columns).toHaveLength(3);
        expect(value(doc, 0, 0)).toBe("a");
        // The old second column is now third, and still holds what it held.
        expect(value(doc, 0, 2)).toBe("b");
    });

    it("adds a row without inventing cells", () => {
        const doc = docWith([["a", "b"]]);
        addRow(doc);
        const grid = readGrid(doc);
        expect(grid.rows).toHaveLength(2);
        expect(grid.cells[cellKey(grid.rows[1]!.id, grid.columns[0]!.id)]).toBeUndefined();
    });

    it("initialises a blank table only once", () => {
        const doc = new LoroDoc();
        initialise(doc, { rows: 2, columns: 2 });
        const first = readGrid(doc).rows[0]!.id;
        initialise(doc, { rows: 5, columns: 5 });
        const grid = readGrid(doc);
        expect(grid.rows).toHaveLength(2);
        expect(grid.rows[0]!.id).toBe(first);
    });

    it("stores column shares that add up, whatever it was handed", () => {
        const doc = docWith([["a", "b", "c"]]);
        const [first, second, third] = readGrid(doc).columns.map((column) => column.id);
        // Two numbers for three columns, and they do not add up to anything in particular. Both are
        // ordinary: a drag names the two columns either side of one boundary, and two people dragging
        // two different boundaries leave a set that only the CRDT has ever seen as a whole.
        setColumnWidths(doc, { [first!]: 60, [second!]: 20 });
        const widths = readGrid(doc).columns.map((column) => column.width!);
        expect(widths.reduce((sum, width) => sum + width, 0)).toBeCloseTo(100, 1);
        expect(widths[0]! / widths[1]!).toBeCloseTo(3, 1);
        expect(third).toBeDefined();
    });

    it("gives a new column a share of an arranged grid, and takes a deleted one's back", () => {
        const doc = docWith([["a", "b"]]);
        const [first, second] = readGrid(doc).columns.map((column) => column.id);
        setColumnWidths(doc, { [first!]: 70, [second!]: 30 });

        addColumn(doc);
        const three = readGrid(doc).columns.map((column) => column.width!);
        expect(three).toHaveLength(3);
        expect(three.reduce((sum, width) => sum + width, 0)).toBeCloseTo(100, 1);
        // Each of the two gave up the same fraction, so what they meant by 70:30 survives.
        expect(three[0]! / three[1]!).toBeCloseTo(70 / 30, 1);

        removeColumn(doc, second!);
        const two = readGrid(doc).columns.map((column) => column.width!);
        expect(two).toHaveLength(2);
        expect(two.reduce((sum, width) => sum + width, 0)).toBeCloseTo(100, 1);
    });

    it("leaves a grid nobody has arranged alone", () => {
        const doc = docWith([["a", "b"]]);
        addColumn(doc);
        expect(readGrid(doc).columns.every((column) => column.width === undefined)).toBe(true);
    });

    it("goes back to columns that fit their content", () => {
        const doc = docWith([["a", "b"]]);
        const [first] = readGrid(doc).columns.map((column) => column.id);
        setColumnWidths(doc, { [first!]: 80 });
        expect(readGrid(doc).columns[0]!.width).toBeDefined();
        clearColumnWidths(doc);
        expect(readGrid(doc).columns.every((column) => column.width === undefined)).toBe(true);
    });
});

/**
 * Replacing a table's contents — what `table.setCells` does, and the half of it that is not
 * `fillFromCells` (ADR 0058).
 *
 * The property that matters is that it is done **to the existing document** rather than to a fresh
 * one. A new `LoroDoc` shares no history with the copy on the server, so the "update" it exports is a
 * second table rather than a change to the first, and the two merge into a grid with both sets of
 * rows in it — which reads as the fill having appended.
 */
describe("replacing a grid's contents", () => {
    it("leaves nothing of what was there", () => {
        const doc = docWith([
            ["Country", "Capital", "Population"],
            ["France", "Paris", "68m"],
            ["Germany", "Berlin", "84m"]
        ]);
        clearGrid(doc);

        const empty = readGrid(doc);
        expect(empty.rows).toEqual([]);
        expect(empty.columns).toEqual([]);
        // The cells go with the rows and columns. One left behind is invisible until a reused id
        // brings it back, which is the failure `removeRow` already guards against.
        expect(Object.keys(empty.cells)).toEqual([]);
    });

    it("fills the same document again, and the grid is only the new one", () => {
        const doc = docWith([
            ["a", "b"],
            ["c", "d"]
        ]);
        clearGrid(doc);
        fillFromCells(doc, [
            ["Country", "Capital"],
            ["Spain", "Madrid"]
        ]);

        const grid = readGrid(doc);
        expect(grid.rows).toHaveLength(2);
        expect(grid.columns).toHaveLength(2);
        expect(value(doc, 0, 0)).toBe("Country");
        expect(value(doc, 1, 1)).toBe("Madrid");
    });

    it("sends only what changed, so a concurrent edit survives", () => {
        // The service's half, in miniature: import the platform's copy, note the version, replace,
        // export `from` that version. A peer that wrote somewhere else keeps its write.
        const server = docWith([["old"]]);
        const service = new LoroDoc();
        service.import(server.export({ mode: "snapshot" }));

        const from = service.version();
        clearGrid(service);
        fillFromCells(service, [["Country"], ["Spain"]]);
        const update = service.export({ mode: "update", from });

        // Somebody else added a column on the server in the meantime.
        addColumn(server);
        server.import(update);

        const grid = readGrid(server);
        expect(grid.rows).toHaveLength(2);
        // The replacement's one column, plus the one the other peer added while it was working.
        expect(grid.columns).toHaveLength(2);
        expect(value(server, 0, 0)).toBe("Country");
    });
});

describe("a cell as a document", () => {
    /**
     * The editor binds to a *container*, so it has to be handed one before anything has been typed
     * (ADR 0072) — which is what makes these two properties worth pinning rather than reading.
     */
    it("hands back the same text container every time", () => {
        const doc = new LoroDoc();
        initialise(doc, { rows: 1, columns: 1 });
        const grid = readGrid(doc);
        const row = grid.rows[0]!.id;
        const column = grid.columns[0]!.id;

        const first = cellTextContainer(doc, row, column);
        first.insert(0, "# Heading");
        doc.commit();
        const second = cellTextContainer(doc, row, column);

        expect(second.toString()).toBe("# Heading");
        // The same container, not a second block beside it: a cell with two text blocks shows the
        // first and loses whatever was typed into the other.
        expect(readGrid(doc).cells[cellKey(row, column)]).toHaveLength(1);
    });

    it("is the same text `setCellText` writes and `readGrid` reads", () => {
        // The import path and the editor path are two ways into one cell, and a table filled from a
        // pasted markdown table has to be one the editor can then be opened on.
        const doc = docWith([["Spain", "Madrid"]]);
        const grid = readGrid(doc);
        const row = grid.rows[0]!.id;
        const column = grid.columns[0]!.id;

        expect(cellTextContainer(doc, row, column).toString()).toBe("Spain");

        cellTextContainer(doc, row, column).insert(5, ", the whole of it");
        doc.commit();
        expect(readGrid(doc).cells[cellKey(row, column)]![0]!.text).toBe("Spain, the whole of it");
    });

    it("keeps a cell's markdown exactly as it was typed", () => {
        // The promise a table stops being markdown for: a pipe is a pipe, a newline is a newline, and
        // now a heading is a heading — none of them escaped on the way in or out.
        const doc = new LoroDoc();
        initialise(doc, { rows: 1, columns: 1 });
        const grid = readGrid(doc);
        const written = "## Q3\n\n- one | two\n- three";
        cellTextContainer(doc, grid.rows[0]!.id, grid.columns[0]!.id).insert(0, written);
        doc.commit();

        expect(readGrid(doc).cells[cellKey(grid.rows[0]!.id, grid.columns[0]!.id)]![0]!.text).toBe(written);
    });
});

describe("the setup origin", () => {
    /**
     * The literal in `model.ts`'s callers has to be the one `editor-document` excludes from undo, and
     * the two cannot share a constant: this module is loaded by the table's *service*, under node,
     * where `@note/editor-document` is a browser package. So the binding is here.
     */
    it("is the one the undo manager excludes", async () => {
        // Read as source rather than imported: `@note/editor-document` is a browser package and this
        // suite runs under node. Reading it is also the more honest test of the thing at risk, which
        // is two string literals in two packages drifting apart.
        const { readFile } = await import("node:fs/promises");
        const source = await readFile(
            new URL("../../../editor-document/src/editor/undo-scope.ts", import.meta.url),
            "utf8"
        );
        expect(source).toContain('export const SETUP_ORIGIN = "note-setup";');
    });

    it("stamps the commit that fills an empty grid, and leaves an ordinary one unmarked", () => {
        const marked = new LoroDoc();
        const origins: string[] = [];
        marked.subscribe((event) => origins.push(String(event.origin)));
        initialise(marked, { rows: 2, columns: 2 }, "note-setup");
        marked.commit();
        expect(origins).toContain("note-setup");

        const plain = new LoroDoc();
        const plainOrigins: string[] = [];
        plain.subscribe((event) => plainOrigins.push(String(event.origin)));
        initialise(plain, { rows: 2, columns: 2 });
        plain.commit();
        expect(plainOrigins.some((origin) => origin.startsWith("note-setup"))).toBe(false);
    });

    it("stamps the commit that makes a cell's text", () => {
        const doc = new LoroDoc();
        initialise(doc, { rows: 1, columns: 1 }, "note-setup");
        const grid = readGrid(doc);
        const origins: string[] = [];
        doc.subscribe((event) => origins.push(String(event.origin)));
        cellTextContainer(doc, grid.rows[0]!.id, grid.columns[0]!.id, "note-setup");
        doc.commit();
        expect(origins).toContain("note-setup");
    });
});
