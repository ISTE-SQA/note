import { describe, expect, it } from "vitest";
import { reordered } from "../src/containers/projection.js";

/**
 * Which rows a settle announces for having changed place and nothing else (2026-12-14). The
 * integration half is `section-order.integration.test.ts`; this is the rule on its own.
 */
describe("reordered", () => {
    const level = (parentId: string, before: [string, string][]) => ({
        parentId,
        children: before.map(([id]) => id),
        before: new Map(before)
    });

    it("announces a row whose final key differs from the one it held before the pass", () => {
        const levels = [
            level("page", [
                ["a", "k1"],
                ["b", "k2"]
            ])
        ];
        const keys = new Map([
            ["a", "k3"],
            ["b", "k2"]
        ]);

        expect(reordered(levels, keys, [])).toEqual([
            { containerId: "a", parentId: "page", change: "updated", incidental: "reorder" }
        ]);
    });

    it("announces nothing when every key came back the same, however the pass rewrote them", () => {
        const levels = [
            level("page", [
                ["a", "k1"],
                ["b", "k2"]
            ])
        ];

        expect(
            reordered(
                levels,
                new Map([
                    ["a", "k1"],
                    ["b", "k2"]
                ]),
                []
            )
        ).toEqual([]);
    });

    it("leaves out a row another event of the same settle already pushes", () => {
        const levels = [
            level("page", [
                ["a", "k1"],
                ["b", "k2"]
            ])
        ];
        const changed = [{ containerId: "a", parentId: "page", change: "updated" as const }];
        const keys = new Map([
            ["a", "k9"],
            ["b", "k2"]
        ]);

        expect(reordered(levels, keys, changed)).toEqual([]);
    });

    it("says nothing for a level re-keyed in the order it already had", () => {
        const levels = [
            level("page", [
                ["a", "a1"],
                ["b", "a2"]
            ])
        ];
        const keys = new Map([
            ["a", "Zk"],
            ["b", "Zm"]
        ]);

        expect(reordered(levels, keys, [])).toEqual([]);
    });

    it("says nothing without keys from the tree document, and nothing twice", () => {
        const twice = level("page", [
            ["a", "k1"],
            ["b", "k2"]
        ]);
        const keys = new Map([
            ["a", "k3"],
            ["b", "k2"]
        ]);

        expect(reordered([twice, twice], new Map(), [])).toEqual([]);
        expect(reordered([twice, twice], keys, [])).toHaveLength(1);
    });
});
