import { LoroDoc } from "loro-crdt";
import { describe, expect, it } from "vitest";
import { ContainerTree } from "../src/tree-document.js";

/**
 * These tests are as much about Loro's movable tree as about the wrapper: the whole point of ADR 0003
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

    it("forgets a container that has left this tree, with its subtree", () => {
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

/**
 * One container, two nodes: what a container made with no server becomes when its create reaches the
 * server before the tree update that placed it does (ADR 0042). Each side placed it where it had no
 * node for it, and after the merge both nodes name it. A delete flagged one of them, so the server's
 * reconcile restored the row from the other on one settle and deleted it again on the next — a sent
 * chat draft that came back, for every window, at every change in the account's tree.
 */
describe("a container placed by two peers at once", () => {
    function twinned(): { a: LoroDoc; b: LoroDoc; sync: () => void } {
        const pair = peers();
        new ContainerTree(pair.a, root).root();
        pair.a.commit();
        pair.sync();
        new ContainerTree(pair.a, root).place("draft", root);
        pair.a.commit();
        new ContainerTree(pair.b, root).place("draft", root);
        pair.b.commit();
        pair.sync();
        return pair;
    }

    it("is one placement, the same on both peers", () => {
        const { a, b } = twinned();
        const fromA = new ContainerTree(a, root).placements().filter((placement) => placement.containerId === "draft");
        const fromB = new ContainerTree(b, root).placements().filter((placement) => placement.containerId === "draft");
        expect(fromA).toHaveLength(1);
        expect(fromA).toEqual(fromB);
        expect(new ContainerTree(a, root).placementOf("draft")).toEqual(fromA[0]);
    });

    it("stays in the trash once either peer trashes it, and comes out whole on a restore", () => {
        const { a, b, sync } = twinned();
        new ContainerTree(b, root).setDeleted("draft", "2026-10-07T12:48:00.000Z");
        b.commit();
        sync();
        for (const doc of [a, b]) {
            const placements = new ContainerTree(doc, root).placements().filter((p) => p.containerId === "draft");
            expect(placements.map((placement) => placement.deletedAt)).toEqual(["2026-10-07T12:48:00.000Z"]);
        }

        new ContainerTree(a, root).setDeleted("draft", null);
        a.commit();
        sync();
        expect(new ContainerTree(b, root).placementOf("draft")?.deletedAt).toBeNull();
    });

    it("leaves the document entirely when it leaves the tree", () => {
        const { a, b, sync } = twinned();
        new ContainerTree(a, root).detach("draft");
        a.commit();
        sync();
        expect(new ContainerTree(b, root).has("draft")).toBe(false);
        expect(new ContainerTree(b, root).placements().some((placement) => placement.containerId === "draft")).toBe(
            false
        );
    });
});

/**
 * That a view lets go of the document it was built over (ADR 0041).
 *
 * Every node this class touches is a WebAssembly handle holding a reference into Rust, and a handle
 * that is left to the collector **pins the whole document**: freeing the `LoroDoc` then returns
 * nothing. It is invisible in behaviour and was worth 423 MB across a hundred views of a
 * three-thousand-node document, so the only way to hold the discipline is to measure it.
 *
 * `external` is the number to watch — it counts what lives outside V8's heap, which is where a Loro
 * document lives — rather than `rss`, which in a test worker is mostly uncollected JavaScript.
 */
describe("what a view holds on to", () => {
    it("lets the document go when it and the view are freed", () => {
        const seed = new LoroDoc();
        const built = new ContainerTree(seed, root);
        built.ensureRoot();
        for (let i = 0; i < 2_000; i += 1) {
            built.place(`container-${i}`, root);
        }
        seed.commit();
        const bytes = seed.export({ mode: "snapshot" });
        built.free();
        seed.free();

        const outside = (): number => process.memoryUsage().external / 1048576;
        const round = (): void => {
            const doc = new LoroDoc();
            doc.import(bytes);
            const tree = new ContainerTree(doc, root);
            expect(tree.has("container-1999")).toBe(true);
            expect(tree.placements()).toHaveLength(2_001);
            tree.free();
            doc.free();
        };

        round();
        const settled = outside();
        for (let i = 0; i < 40; i += 1) {
            round();
        }
        // Leaked, one round pins its whole document: about 2.8 MB apiece, 110 MB over forty.
        expect(outside() - settled).toBeLessThan(20);
    }, 60_000);
});
