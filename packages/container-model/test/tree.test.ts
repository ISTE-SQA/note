import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { appendAfter, between, betweenMany } from "../src/sort-key.js";
import { ancestorsOf, buildForest, compareSiblings, wouldCreateCycle } from "../src/tree.js";

function container(id: string, parentId: string | null, sortKey = "a0"): Container & { sortKey: string } {
    return {
        id,
        type: "directory",
        pluginId: "note.core",
        parentId,
        title: id,
        icon: null,
        ownerId: "owner",
        config: null,
        hasChildren: false,
        permission: "admin",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        deletedAt: null,
        sortKey
    };
}

describe("sort keys", () => {
    it("orders inserts wherever they land", () => {
        const first = between();
        const last = appendAfter(first);
        const middle = between(first, last);
        expect([first, middle, last].every((key, index, all) => index === 0 || all[index - 1]! < key)).toBe(true);
    });

    it("bulk-generates keys in order", () => {
        const keys = betweenMany(null, null, 20);
        for (let index = 1; index < keys.length; index += 1) {
            expect(keys[index - 1]! < keys[index]!).toBe(true);
        }
    });

    it("survives repeated insertion at the very front", () => {
        let head = between();
        for (let index = 0; index < 100; index += 1) {
            const next = between(null, head);
            expect(next < head).toBe(true);
            head = next;
        }
    });

    it("survives repeated insertion at the same interior spot", () => {
        const low = between();
        const high = appendAfter(low);
        let cursor = low;
        for (let index = 0; index < 100; index += 1) {
            const next = between(cursor, high);
            expect(cursor < next && next < high).toBe(true);
            cursor = next;
        }
    });
});

describe("sibling comparison", () => {
    it("breaks ties by id so ordering is total", () => {
        expect(compareSiblings({ sortKey: "a", id: "1" }, { sortKey: "b", id: "0" })).toBeLessThan(0);
        expect(compareSiblings({ sortKey: "a", id: "2" }, { sortKey: "a", id: "1" })).toBeGreaterThan(0);
        expect(compareSiblings({ sortKey: "a", id: "1" }, { sortKey: "a", id: "1" })).toBe(0);
    });
});

describe("forests", () => {
    it("nests children under their parents", () => {
        const forest = buildForest([container("root", null), container("child", "root"), container("leaf", "child")]);
        expect(forest).toHaveLength(1);
        expect(forest[0]!.container.id).toBe("root");
        expect(forest[0]!.children[0]!.container.id).toBe("child");
        expect(forest[0]!.children[0]!.children[0]!.container.id).toBe("leaf");
    });

    it("treats a container whose parent was not loaded as a root of its own", () => {
        const forest = buildForest([container("child", "not-loaded")]);
        expect(forest.map((node) => node.container.id)).toEqual(["child"]);
    });
});

describe("cycle detection", () => {
    const byId = new Map(
        [container("root", null), container("a", "root"), container("b", "a"), container("other", "root")].map(
            (item) => [item.id, item as Container]
        )
    );

    it("rejects moving a container into itself or its own subtree", () => {
        expect(wouldCreateCycle("a", "a", byId)).toBe(true);
        expect(wouldCreateCycle("a", "b", byId)).toBe(true);
        expect(wouldCreateCycle("root", "b", byId)).toBe(true);
    });

    it("allows moves that stay outside the subtree", () => {
        expect(wouldCreateCycle("a", "other", byId)).toBe(false);
        expect(wouldCreateCycle("b", "root", byId)).toBe(false);
        expect(wouldCreateCycle("a", null, byId)).toBe(false);
    });

    it("does not hang on an already-cyclic map", () => {
        const cyclic = new Map([container("x", "y"), container("y", "x")].map((item) => [item.id, item as Container]));
        expect(ancestorsOf("x", cyclic).length).toBeLessThanOrEqual(2);
    });
});
