import { adopt, childrenOf, containersById, ensureChildren, hasLoadedChildren } from "@/state/containers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Container } from "@note/protocol";

/**
 * Containers the server pushed, applied (ADR 0137).
 *
 * **This file used to be `reconcile-coalesce.test.ts`**, and what it measured is why the push exists.
 * A `containerChanged` frame said only that something about a container had changed, so a client
 * could do nothing with one but ask what — and changes arrive in bursts, not one at a time: a mirror
 * pass finishing, a bulk move, a workflow writing its results. Twenty-five renames were twenty-five
 * requests in every open window; twenty-five creations into one folder were twenty-five listings of
 * that folder, each throwing away what the last had fetched. The old shell answered that with a
 * fifty-millisecond debouncer, which made it one request instead of twenty-five.
 *
 * The row arrives now, so the correct number of requests is **zero**, and that is what these assert.
 * The other half is what a shell must *not* do with a pushed row: the server sends one to everyone
 * who can read the container, which is not the same set as everyone who wants it in memory.
 */

const { getContainer, getContainers, listChildren, listeners } = vi.hoisted(() => ({
    getContainer: vi.fn(async (_id: string) => undefined as unknown),
    getContainers: vi.fn(async (_ids: readonly string[]) => new Map<string, unknown>()),
    listChildren: vi.fn(async (_id: string) => ({ items: [] as unknown[], nextCursor: null })),
    /** The store subscribes on import; this is how a frame is put on the wire. */
    listeners: new Set<(message: unknown) => void>()
}));

vi.mock("@/state/auth", () => ({
    api: {
        listChildren: (id: string) => listChildren(id),
        listRoots: async () => [],
        getContainer: (id: string) => getContainer(id),
        getContainers: (ids: readonly string[]) => getContainers(ids)
    },
    currentUser: { value: undefined }
}));
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/lib/connection", () => ({
    connection: {
        state: { value: "open" },
        on: (listener: (message: unknown) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }
    }
}));
vi.mock("vue-sonner", () => ({ toast: { error: () => {}, success: () => {} } }));

function container(id: string, parentId: string | null): Container {
    return {
        id,
        type: "document",
        pluginId: "dev.note.document",
        parentId,
        sortKey: id,
        title: id,
        icon: null,
        color: null,
        ownerId: "owner",
        config: null,
        linkTo: null,
        hasChildren: false,
        permission: "edit",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        deletedAt: null
    } as Container;
}

/** One pushed batch, exactly as the gateway relays it. */
function push(rows: Container[], removed: string[] = []): void {
    for (const listener of listeners) {
        listener({
            channel: "sync",
            type: "containers",
            rows,
            removed,
            documents: [],
            references: [],
            watermark: 1,
            complete: true
        });
    }
}

/** Long enough for anything the old design would have scheduled. Nothing should be waiting. */
async function settle(): Promise<void> {
    await vi.advanceTimersByTimeAsync(120);
}

beforeEach(async () => {
    vi.useFakeTimers();
    getContainers.mockImplementation(async (ids: readonly string[]) => {
        const found = new Map<string, unknown>();
        for (const id of ids) {
            found.set(id, container(id, "folder"));
        }
        return found;
    });
});

afterEach(() => {
    vi.useRealTimers();
    containersById.clear();
    getContainer.mockClear();
    getContainers.mockClear();
    listChildren.mockClear();
});

describe("a burst of pushed rows", () => {
    it("applies twenty-five renames without asking the server anything", async () => {
        const ids = Array.from({ length: 25 }, (_, index) => `c${index}`);
        adopt(ids.map((id) => container(id, "folder")));

        push(ids.map((id) => ({ ...container(id, "folder"), title: `renamed ${id}` })));
        await settle();

        // The measurement this replaces: 25 frames were 25 single `GET`s, then one batched `GET`
        // after a debounce. It is none, and the titles are already right.
        expect(getContainers).not.toHaveBeenCalled();
        expect(getContainer).not.toHaveBeenCalled();
        expect(containersById.get("c7")?.title).toBe("renamed c7");
    });

    it("puts twenty-five new children into an open level without listing it", async () => {
        adopt([container("folder", null)]);
        await ensureChildren("folder");
        expect(hasLoadedChildren("folder")).toBe(true);
        listChildren.mockClear();

        push(Array.from({ length: 25 }, (_, index) => container(`new${index}`, "folder")));
        await settle();

        // 25 listings of the same folder, then one. Now none — the rows are the listing.
        expect(listChildren).not.toHaveBeenCalled();
        expect(childrenOf("folder")).toHaveLength(25);
    });

    it("keeps siblings in the order a listing would have put them in", async () => {
        adopt([container("folder", null)]);
        await ensureChildren("folder");

        // Arriving out of order, which is what a burst does.
        push([container("c", "folder"), container("a", "folder"), container("b", "folder")]);

        // `compareSiblings`, the same comparison a fetched page is sorted by — so a container created
        // elsewhere lands where the next listing would have put it rather than at the end.
        expect(childrenOf("folder").map((child) => child.id)).toEqual(["a", "b", "c"]);
    });

    it("drops a row the instant it is deleted", () => {
        adopt([container("doomed", "folder")]);

        push([{ ...container("doomed", "folder"), deletedAt: new Date().toISOString() }]);

        // Not after a coalescing delay: a deleted row must leave the sidebar now. That was already
        // true of a deletion and is now true of a rename and a move as well.
        expect(containersById.has("doomed")).toBe(false);
    });

    it("drops a row that was destroyed outright", () => {
        adopt([container("purged", "folder")]);

        push([], ["purged"]);

        expect(containersById.has("purged")).toBe(false);
    });

    it("holds a container it has never heard of, whose level nobody has opened", async () => {
        adopt([container("folder", null)]);

        // This used to be dropped: the map was a cache of what had been looked at, and a row for a
        // level nobody had expanded was not worth keeping. It is the model now (ADR 0141), so a row
        // this account may read is held whether or not anything is drawn from it — which is what
        // makes every read below a lookup instead of a request.
        push([container("stranger", "somewhere-else")]);
        await settle();

        expect(containersById.has("stranger")).toBe(true);
        expect(getContainers).not.toHaveBeenCalled();
    });

    it("gives a collapsed parent its chevron when a child arrives beneath it", () => {
        adopt([container("collapsed", null)]);
        expect(containersById.get("collapsed")?.hasChildren).toBe(false);

        // The case that made this matter is a document's sections (ADR 0011), created by the server
        // as you type into a collapsed row. The child is kept now as well as counted, so the chevron
        // and the level behind it are the same fact rather than two.
        push([container("section", "collapsed")]);

        expect(containersById.has("section")).toBe(true);
        expect(childrenOf("collapsed").map((child) => child.id)).toEqual(["section"]);
    });

    it("takes a row out of the level it left when it moves", async () => {
        adopt([container("here", null), container("there", null)]);
        await ensureChildren("here");
        await ensureChildren("there");
        push([container("wanderer", "here")]);
        expect(childrenOf("here").map((child) => child.id)).toEqual(["wanderer"]);

        push([container("wanderer", "there")]);

        expect(childrenOf("here")).toHaveLength(0);
        expect(childrenOf("there").map((child) => child.id)).toEqual(["wanderer"]);
    });
});
