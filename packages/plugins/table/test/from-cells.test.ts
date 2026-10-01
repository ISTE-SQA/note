import { readGrid } from "../src/lib/model.js";
import plugin from "../src/index";
import type { ContainerContext, ContainerTypeImpl } from "@note/plugin-api";
import { decodeBase64 } from "@note/protocol";
import { LoroDoc } from "loro-crdt";
import { describe, expect, it, vi } from "vitest";

/**
 * `table.fromCells` — what a pasted markdown table calls (ADR 0223).
 *
 * The table is made filled: the cells ride the create as the document's first update, and the new
 * container is never opened to be written. That second half is the round trip this exists to save,
 * so the context here has a `document` that fails the test if anybody reaches for it.
 */

const table = plugin.containerTypes.find((type) => type.type === "table") as ContainerTypeImpl;
const fromCells = table.capabilities!.find((capability) => capability.name === "table.fromCells")!;

describe("table.fromCells", () => {
    it("sends the grid with the create, and never opens the table it made", async () => {
        const create = vi.fn(async (request: { crdt?: string }) => ({ id: "t1", ...request }));
        const document = vi.fn(() => {
            throw new Error("opened the new table");
        });
        const ctx = { containerId: "page", containers: { create }, document } as unknown as ContainerContext;

        const result = await fromCells.invoke(
            {
                cells: [
                    ["City", "Pop"],
                    ["Paris", "2.1M"]
                ],
                parentId: "page",
                title: "City"
            },
            ctx
        );

        expect(result).toEqual({ containerId: "t1" });
        expect(document).not.toHaveBeenCalled();
        expect(create).toHaveBeenCalledTimes(1);
        const request = create.mock.calls[0]![0] as { type: string; parentId: string; title: string; crdt: string };
        expect(request).toMatchObject({ type: "table", parentId: "page", title: "City" });

        const doc = new LoroDoc();
        doc.import(decodeBase64(request.crdt)!);
        const grid = readGrid(doc);
        expect(grid.columns).toHaveLength(2);
        expect(grid.rows).toHaveLength(2);
        expect(grid.headerRow).toBe(true);
        expect(JSON.stringify(grid.cells)).toContain("Paris");
    });
});
