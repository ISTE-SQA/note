import { ContainerTree, type ContainerPlacement } from "@note/container-model";
import { LoroDoc } from "loro-crdt";
import { describe, expect, it } from "vitest";
import { closesCycle, rootedPlacements } from "../src/containers/tree/guards.js";

/**
 * The two questions `TreeService.reconcile` asks before it writes a peer's placement into the columns
 * (14 December review, M3), against a real Loro document shaped the way the attack shapes it.
 */

/** The server's document: root → B → A, which is also what the columns say. */
function serverDocument(): LoroDoc {
    const doc = new LoroDoc();
    doc.setPeerId(999_999_999n);
    const tree = new ContainerTree(doc, "root");
    tree.ensureRoot();
    tree.place("B", "root");
    tree.place("A", "B");
    doc.commit();
    return doc;
}

/**
 * A second, parentless node naming A, and a node naming B beneath it — raw Loro ops, which no
 * `ContainerTree` method would write. Each from a peer of its own, so both nodes' ids sort before
 * the server's and answer for their containers (`ContainerTree.twins`).
 */
function craftCycle(server: LoroDoc): void {
    const first = new LoroDoc();
    first.setPeerId(1n);
    first.import(server.export({ mode: "snapshot" }));
    const fakeA = first.getTree("containers").createNode();
    fakeA.data.set("containerId", "A");
    first.commit();
    server.import(first.export({ mode: "update", from: server.version() }));

    const second = new LoroDoc();
    second.setPeerId(2n);
    second.import(server.export({ mode: "snapshot" }));
    const fakeB = second.getTree("containers").getNodeByID(fakeA.id)!.createNode();
    fakeB.data.set("containerId", "B");
    second.commit();
    server.import(second.export({ mode: "update", from: server.version() }));
}

describe("rootedPlacements", () => {
    it("leaves out a parentless node and everything hung beneath it", () => {
        const server = serverDocument();
        craftCycle(server);
        const placements = new ContainerTree(server, "root").placements();
        const byId = new Map(placements.map((placement) => [placement.containerId, placement]));
        // The shape the review reproduced: A answers as parentless, B as A's child.
        expect(byId.get("A")?.parentId).toBeNull();
        expect(byId.get("B")?.parentId).toBe("A");

        const rooted = rootedPlacements(placements, "root");
        expect(rooted.has("root")).toBe(true);
        expect(rooted.has("A")).toBe(false);
        expect(rooted.has("B")).toBe(false);
    });

    it("keeps every placement of an ordinary tree", () => {
        const placements = new ContainerTree(serverDocument(), "root").placements();
        expect(rootedPlacements(placements, "root")).toEqual(new Set(["root", "A", "B"]));
    });

    it("does not loop on placements that describe a cycle", () => {
        const placements: ContainerPlacement[] = [
            { containerId: "root", parentId: null, sortKey: "80", deletedAt: null },
            { containerId: "A", parentId: "B", sortKey: "80", deletedAt: null },
            { containerId: "B", parentId: "A", sortKey: "80", deletedAt: null },
            { containerId: "C", parentId: "root", sortKey: "81", deletedAt: null }
        ];
        expect(rootedPlacements(placements, "root")).toEqual(new Set(["root", "C"]));
    });
});

describe("closesCycle", () => {
    const columns = new Map<string, string | null>([
        ["root", null],
        ["B", "root"],
        ["A", "B"]
    ]);
    const parentOf = (id: string): string | null | undefined => columns.get(id);

    it("refuses to put a container under its own descendant", () => {
        expect(closesCycle(parentOf, "B", "A")).toBe(true);
        expect(closesCycle(parentOf, "B", "B")).toBe(true);
    });

    it("lets a container go anywhere that is not beneath it", () => {
        expect(closesCycle(parentOf, "A", "root")).toBe(false);
        expect(closesCycle(parentOf, "A", "B")).toBe(false);
    });

    it("refuses a parent whose own chain already loops, and ends", () => {
        const broken = new Map<string, string | null>([
            ["X", "Y"],
            ["Y", "X"]
        ]);
        expect(closesCycle((id) => broken.get(id), "Z", "X")).toBe(true);
    });
});
