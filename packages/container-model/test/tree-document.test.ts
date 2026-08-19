import { LoroDoc } from "loro-crdt";
import { describe, expect, it } from "vitest";
import { ContainerTree } from "../src/tree-document.js";

/**
 * These tests are as much about Loro's movable tree as about the wrapper: the whole point of ADR 0040
 * is that concurrent structural edits have an answer nobody has to be asked about, and this file is
 * where that claim is checked rather than assumed.
 */

const root = "00000000-0000-0000-0000-000000000000";

function sorted(tree: ContainerTree, parentId: string | null): string[] {
    return tree
        .placements()
        .filter((placement) => placement.parentId === parentId)
        .sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0))
        .map((placement) => placement.containerId);
}

/** Two peers over one document, exchanged by hand so a test can decide when they hear each other. */
function peers(): { a: LoroDoc; b: LoroDoc; sync: () => void } {
    const a = new LoroDoc();
    const b = new LoroDoc();
    return {
        a,
        b,
        sync() {
            const fromA = a.export({ mode: "update", from: b.oplogVersion() });
            const fromB = b.export({ mode: "update", from: a.oplogVersion() });
            b.import(fromA);
            a.import(fromB);
        }
    };
}

describe("the tree document", () => {
    it("places containers under a root and orders them", () => {
        const tree = new ContainerTree(new LoroDoc(), root);
        tree.root();
        tree.place("a", root);
        tree.place("b", root);
        tree.place("c", root, 0);

        expect(sorted(tree, root)).toEqual(["c", "a", "b"]);
        expect(tree.placementOf("a")?.parentId).toBe(root);
        expect(tree.placementOf(root)?.parentId).toBeNull();
    });

    it("moves a container between parents, subtree and all", () => {
        const doc = new LoroDoc();
        const tree = new ContainerTree(doc, root);
        tree.root();
        tree.place("folder", root);
        tree.place("other", root);
        tree.place("page", "folder");

        tree.place("folder", "other");

        const fresh = new ContainerTree(doc, root);
        expect(fresh.placementOf("folder")?.parentId).toBe("other");
        expect(fresh.placementOf("page")?.parentId).toBe("folder");
    });

    it("refuses a move that would swallow the mover", () => {
        const tree = new ContainerTree(new LoroDoc(), root);
        tree.root();
        tree.place("parent", root);
        tree.place("child", "parent");

        expect(() => tree.place("parent", "child")).toThrow();
    });

    it("keeps a trashed container in the document, and takes it out again", () => {
        const doc = new LoroDoc();
        const tree = new ContainerTree(doc, root);
        tree.root();
        tree.place("page", root);

        tree.setDeleted("page", "2026-08-19T00:00:00.000Z");
        expect(new ContainerTree(doc, root).placementOf("page")?.deletedAt).toBe("2026-08-19T00:00:00.000Z");

        tree.setDeleted("page", null);
        expect(new ContainerTree(doc, root).placementOf("page")?.deletedAt).toBeNull();
    });

    it("forgets a container that has left this ACL root, with its subtree", () => {
        const doc = new LoroDoc();
        const tree = new ContainerTree(doc, root);
        tree.root();
        tree.place("folder", root);
        tree.place("page", "folder");

        tree.detach("folder");

        const fresh = new ContainerTree(doc, root);
        expect(fresh.has("folder")).toBe(false);
        expect(fresh.placements().map((placement) => placement.containerId)).toEqual([root]);
    });

    // --- the part that is the reason for all of this ------------------------------------------------

    it("converges when two disconnected peers move the same container to different parents", () => {
        const { a, b, sync } = peers();
        const seed = new ContainerTree(a, root);
        seed.root();
        seed.place("left", root);
        seed.place("right", root);
        seed.place("page", root);
        a.commit();
        sync();

        new ContainerTree(a, root).place("page", "left");
        a.commit();
        new ContainerTree(b, root).place("page", "right");
        b.commit();
        sync();

        const onA = new ContainerTree(a, root).placementOf("page");
        const onB = new ContainerTree(b, root).placementOf("page");
        expect(onA?.parentId).toBe(onB?.parentId);
        expect(["left", "right"]).toContain(onA?.parentId);
    });

    it("converges without a cycle when two peers each move one container under the other", () => {
        const { a, b, sync } = peers();
        const seed = new ContainerTree(a, root);
        seed.root();
        seed.place("one", root);
        seed.place("two", root);
        a.commit();
        sync();

        new ContainerTree(a, root).place("one", "two");
        a.commit();
        new ContainerTree(b, root).place("two", "one");
        b.commit();
        sync();

        for (const doc of [a, b]) {
            const tree = new ContainerTree(doc, root);
            // Whichever way it resolved, walking up from either container must reach the root rather
            // than going round for ever. That is the property SQL's last-write-wins could not give.
            for (const start of ["one", "two"]) {
                const seen = new Set<string>();
                let current: string | null = start;
                while (current !== null && current !== root) {
                    expect(seen.has(current)).toBe(false);
                    seen.add(current);
                    current = tree.placementOf(current)?.parentId ?? null;
                }
                expect(current).toBe(root);
            }
        }
        expect(new ContainerTree(a, root).placements()).toEqual(new ContainerTree(b, root).placements());
    });

    it("keeps both containers when two peers each add one to the same parent", () => {
        const { a, b, sync } = peers();
        new ContainerTree(a, root).root();
        a.commit();
        sync();

        new ContainerTree(a, root).place("from-a", root);
        a.commit();
        new ContainerTree(b, root).place("from-b", root);
        b.commit();
        sync();

        expect(sorted(new ContainerTree(a, root), root).sort()).toEqual(["from-a", "from-b"]);
        expect(sorted(new ContainerTree(a, root), root)).toEqual(sorted(new ContainerTree(b, root), root));
    });

    it("resolves a trash-versus-restore race to one answer on both peers", () => {
        const { a, b, sync } = peers();
        const seed = new ContainerTree(a, root);
        seed.root();
        seed.place("page", root);
        a.commit();
        sync();

        new ContainerTree(a, root).setDeleted("page", "2026-08-19T00:00:00.000Z");
        a.commit();
        new ContainerTree(b, root).setDeleted("page", null);
        b.commit();
        sync();

        expect(new ContainerTree(a, root).placementOf("page")?.deletedAt).toBe(
            new ContainerTree(b, root).placementOf("page")?.deletedAt ?? null
        );
    });
});
