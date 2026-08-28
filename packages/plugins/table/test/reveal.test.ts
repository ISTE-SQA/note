import { fillFromCells, setHeaderRow } from "../src/lib/model.js";
import { registerGrid } from "../src/lib/grids.js";
import plugin from "../src/index";
import type { ContainerContext, ContainerTypeImpl, RevealTarget } from "@note/plugin-api";
import { LoroDoc } from "loro-crdt";
import { describe, expect, it, vi } from "vitest";

/**
 * Going to the cell a search found (ADR 0059, ADR 0087).
 *
 * The interesting half is the one that has no locator. A hit from this table's own `Ctrl+F` says
 * which cell, because this plugin wrote it; a hit from the **platform's index** cannot, because there
 * is one `search_document` row per container and all it can say is that this table matched. What it
 * does carry is the words somebody typed, and finding those again is the difference between arriving
 * at the table and arriving at the cell — which is what a reader who searched for a word asked for.
 */

const table = plugin.containerTypes.find((type) => type.type === "table") as ContainerTypeImpl;

function context(cells: string[][]): { ctx: ContainerContext; select: ReturnType<typeof vi.fn> } {
    const doc = new LoroDoc();
    fillFromCells(doc, cells);
    setHeaderRow(doc, true);
    const ctx = {
        containerId: "t1",
        container: { value: { id: "t1", type: "table", icon: null } },
        document: () => Promise.resolve({ doc, ready: Promise.resolve() })
    } as unknown as ContainerContext;
    const select = vi.fn(() => true);
    registerGrid(ctx, { select });
    return { ctx, select };
}

const grid = [
    ["Step", "Owner", "Duration"],
    ["Drain", "ops", "10m"],
    ["Migrate", "platform", "40m"]
];

function target(extra: Partial<RevealTarget>): RevealTarget {
    return { containerId: "t1", type: "table", title: "Table", ...extra };
}

describe("revealing a hit in a table", () => {
    it("puts the caret in the cell whose text was searched for", async () => {
        const { ctx, select } = context(grid);

        await expect(table.reveal?.(ctx, target({ query: "platform" }))).resolves.toBe(true);
        expect(select).toHaveBeenCalledWith({ row: 2, column: 1, from: 0, to: 8 });
    });

    it("takes the first match in reading order, as every other go-to does", async () => {
        const { ctx, select } = context([
            ["a", "b"],
            ["needle here", "and needle again"]
        ]);

        await table.reveal?.(ctx, target({ query: "needle" }));
        expect(select).toHaveBeenCalledWith({ row: 1, column: 0, from: 0, to: 6 });
    });

    it("still prefers a locator this plugin wrote, which names a match rather than the first one", async () => {
        const { ctx, select } = context(grid);
        const locator = { row: 1, column: 2, from: 0, to: 3 };

        await table.reveal?.(ctx, target({ locator, query: "platform" }));
        expect(select).toHaveBeenCalledWith(locator);
    });

    it("answers no when the words are not in the grid, and the page keeps what it showed", async () => {
        // The index stems and matches prefixes; this does neither, so a hit it found is not always a
        // string that is in a cell.
        const { ctx, select } = context(grid);

        await expect(table.reveal?.(ctx, target({ query: "migrations" }))).resolves.toBe(false);
        expect(select).not.toHaveBeenCalled();
    });

    it("answers no for an ordinary open, which carries no words at all", async () => {
        const { ctx, select } = context(grid);

        await expect(table.reveal?.(ctx, target({}))).resolves.toBe(false);
        expect(select).not.toHaveBeenCalled();
    });
});
