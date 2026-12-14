import type { Container } from "@note/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePagedChildren, type PagedChildren } from "../src/components/container-list/paging.js";

/**
 * A listing's links follow their targets (`container-list/paging.ts`).
 *
 * A link row draws its target's title, type and icon, and the targets were fetched once for the life
 * of the listing: a renamed, moved or deleted target went on being drawn as it was when the listing
 * opened, through every reload, until the view was closed. A change to the target names the target,
 * never the link, so nothing a view heard could even reach the row.
 */

const level = "level-1";

function container(id: string, overrides: Partial<Container> = {}): Container {
    return {
        id,
        type: "document",
        pluginId: "dev.note.document",
        parentId: level,
        rootId: "root",
        sortKey: "a0",
        title: id,
        icon: null,
        color: null,
        config: null,
        ownerId: "owner",
        permission: "admin",
        hasChildren: false,
        linkTo: null,
        createdAt: "2026-12-14T00:00:00.000Z",
        updatedAt: "2026-12-14T00:00:00.000Z",
        deletedAt: null,
        ...overrides
    } as Container;
}

const link = container("link-1", { type: "link", title: "Old name", linkTo: "target-1" });
const plain = container("doc-1", { title: "A document" });

/** A listing of {@link link} and {@link plain}, whose resolver answers from `world` and counts its calls. */
function listing(world: Map<string, Container>): { list: PagedChildren; asked: string[][] } {
    const asked: string[][] = [];
    const list = usePagedChildren(async () => ({ items: [link, plain], next: undefined }), {
        resolveLinks: async (ids) => {
            asked.push([...ids]);
            return new Map(ids.flatMap((id) => (world.has(id) ? [[id, world.get(id)!] as const] : [])));
        }
    });
    return { list, asked };
}

/** Lets the first page and its link resolution land. */
async function settled(): Promise<void> {
    for (let turn = 0; turn < 5; turn += 1) {
        await Promise.resolve();
    }
}

const titleOf = (list: PagedChildren, id: string) => list.items.value.find((row) => row.id === id)?.title;

afterEach(() => {
    vi.useRealTimers();
});

describe("a listing's links follow what they point at", () => {
    it("draws a link as its target, keeping the link's id", async () => {
        const world = new Map([["target-1", container("target-1", { title: "Target", parentId: "elsewhere" })]]);
        const { list } = listing(world);
        await settled();
        const row = list.items.value.find((item) => item.id === "link-1");
        expect(row).toMatchObject({ id: "link-1", title: "Target", linkTo: "target-1", parentId: level });
        list.dispose();
    });

    it("asks about a renamed target again, in one request for a burst, and ignores ids it holds no link to", async () => {
        const world = new Map([["target-1", container("target-1", { title: "Target" })]]);
        const { list, asked } = listing(world);
        await settled();
        world.set("target-1", container("target-1", { title: "Renamed" }));
        asked.length = 0;

        await Promise.all([
            list.refreshTargets(["target-1"]),
            list.refreshTargets(["doc-1", "unrelated"]),
            list.refreshTargets(["target-1"])
        ]);

        expect(asked).toEqual([["target-1"]]);
        expect(titleOf(list, "link-1")).toBe("Renamed");
        list.dispose();
    });

    it("asks nothing when no id is a held link's target", async () => {
        const { list, asked } = listing(new Map([["target-1", container("target-1")]]));
        await settled();
        asked.length = 0;
        await list.refreshTargets(["doc-1", "link-1"]);
        expect(asked).toEqual([]);
        list.dispose();
    });

    it("draws the link itself once its target is gone or in the trash", async () => {
        const world = new Map([["target-1", container("target-1", { title: "Target" })]]);
        const { list } = listing(world);
        await settled();

        world.set("target-1", container("target-1", { title: "Target", deletedAt: "2026-12-14T01:00:00.000Z" }));
        await list.refreshTargets(["target-1"]);
        expect(list.items.value.find((row) => row.id === "link-1")).toMatchObject({ title: "Old name", type: "link" });

        world.set("target-1", container("target-1", { title: "Back" }));
        await list.refreshTargets(["target-1"]);
        expect(titleOf(list, "link-1")).toBe("Back");

        world.delete("target-1");
        await list.refreshTargets(["target-1"]);
        expect(titleOf(list, "link-1")).toBe("Old name");
        list.dispose();
    });

    it("asks about every target again on a reload, rather than keeping what it knew", async () => {
        const world = new Map([["target-1", container("target-1", { title: "Target" })]]);
        const { list, asked } = listing(world);
        await settled();
        world.set("target-1", container("target-1", { title: "Renamed" }));
        asked.length = 0;

        await list.reload();
        await settled();

        expect(asked).toEqual([["target-1"]]);
        expect(titleOf(list, "link-1")).toBe("Renamed");
        list.dispose();
    });

    it("takes a pushed target row with no request, and forgets one pushed into the trash or removed", async () => {
        const world = new Map([["target-1", container("target-1", { title: "Target", parentId: "elsewhere" })]]);
        const { list, asked } = listing(world);
        await settled();
        asked.length = 0;
        const belongs = (row: Container) => row.parentId === level;

        const renamed = container("target-1", { title: "Pushed", parentId: "elsewhere" });
        expect(list.absorb({ rows: [renamed], removed: [] }, belongs)).toEqual([]);
        expect(titleOf(list, "link-1")).toBe("Pushed");

        list.absorb({ rows: [{ ...renamed, deletedAt: "2026-12-14T01:00:00.000Z" }], removed: [] }, belongs);
        expect(titleOf(list, "link-1")).toBe("Old name");

        list.absorb({ rows: [renamed], removed: [] }, belongs);
        list.absorb({ rows: [], removed: ["target-1"] }, belongs);
        expect(titleOf(list, "link-1")).toBe("Old name");
        expect(asked).toEqual([]);
        list.dispose();
    });

    it("settles a refresh still gathering when the listing is disposed", async () => {
        vi.useFakeTimers();
        const { list, asked } = listing(new Map([["target-1", container("target-1")]]));
        await settled();
        asked.length = 0;
        const pending = list.refreshTargets(["target-1"]);
        list.dispose();
        await pending;
        vi.runAllTimers();
        expect(asked).toEqual([]);
    });
});
