import { adopt, containersById, ensureChildren, hasLoadedChildren } from "@/state/containers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Container, ContainerChanged } from "@note/protocol";

/**
 * What a *burst* of change frames costs.
 *
 * One frame is one container, and answering each on its own the instant it lands is right for a
 * rename somebody made while you watched. It is wrong for every way changes actually arrive — a
 * mirror pass finishing, a bulk move, a workflow writing its results — because those are tens of
 * frames in one moment, and every open window answered all of them.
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

function frame(change: ContainerChanged["change"], containerId: string, parentId: string | null): void {
    for (const listener of listeners) {
        listener({ channel: "system", type: "containerChanged", change, containerId, parentId });
    }
}

/** Past the collecting window, and through the requests it then makes. */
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

describe("a burst of change frames", () => {
    it("answers twenty-five renames with one request", async () => {
        const ids = Array.from({ length: 25 }, (_, index) => `c${index}`);
        adopt(ids.map((id) => container(id, "folder")));

        for (const id of ids) {
            frame("updated", id, "folder");
        }
        await settle();

        // The measurement this replaces: 25 frames, 25 single `GET`s, in every open window.
        expect(getContainers).toHaveBeenCalledTimes(1);
        expect([...(getContainers.mock.calls[0]?.[0] ?? [])].sort()).toEqual(ids.sort());
        expect(getContainer).not.toHaveBeenCalled();
    });

    it("lists a level once however many of its children were created in it", async () => {
        adopt([container("folder", null)]);
        await ensureChildren("folder");
        expect(hasLoadedChildren("folder")).toBe(true);
        listChildren.mockClear();

        for (let index = 0; index < 25; index += 1) {
            frame("created", `new${index}`, "folder");
        }
        await settle();

        // 25 listings of the same folder, each throwing away what the last had just fetched.
        expect(listChildren).toHaveBeenCalledTimes(1);
    });

    it("does not ask about a container whose level it is listing anyway", async () => {
        adopt([container("folder", null)]);
        await ensureChildren("folder");
        adopt([container("child", "folder")]);
        listChildren.mockClear();

        frame("created", "other", "folder");
        frame("updated", "child", "folder");
        await settle();

        expect(listChildren).toHaveBeenCalledTimes(1);
        // The listing carries the child's new row, so asking for it as well is the same row twice.
        expect(getContainers).not.toHaveBeenCalled();
    });

    it("drops a row the instant it is deleted, without waiting for the window", () => {
        adopt([container("doomed", "folder")]);

        frame("deleted", "doomed", "folder");

        // Not after the coalescing delay: a deleted row must leave the sidebar now.
        expect(containersById.has("doomed")).toBe(false);
    });

    it("does not re-read a container that was deleted while the window was collecting", async () => {
        adopt([container("doomed", "folder")]);

        frame("updated", "doomed", "folder");
        frame("deleted", "doomed", "folder");
        await settle();

        // The platform keeps a soft-deleted row readable on purpose, so a `GET` here would have been
        // answered — and `cache` would then have had to refuse what this had just asked for.
        expect(getContainers).not.toHaveBeenCalled();
        expect(containersById.has("doomed")).toBe(false);
    });
});
