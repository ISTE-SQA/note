import "@/state/containers";
import { cache, containersById } from "@/state/containers/cache";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Container } from "@note/protocol";

/**
 * A grant reaches the rows beneath it (2026-12-14).
 *
 * `permission` is the reader's and is inherited down the tree, while a grant change pushes only the
 * row it was made on. A share widened from view to edit therefore left every open view of a child
 * read-only until a reload. On `aclChanged` (and on a move, the same change by another road) the
 * window asks again about the rows it holds beneath — once for a burst, in the background.
 */

const { getContainers, listeners } = vi.hoisted(() => ({
    getContainers: vi.fn(
        async (_ids: readonly string[], _options?: unknown) => new Map<string, unknown>() as Map<string, unknown>
    ),
    listeners: new Set<(message: unknown) => void>()
}));

vi.mock("@/state/auth", () => ({
    api: {
        listChildren: async () => ({ items: [], nextCursor: null }),
        listRoots: async () => [],
        getContainer: async () => undefined,
        getContainers: (ids: readonly string[], options?: unknown) => getContainers(ids, options)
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

function container(id: string, parentId: string | null, permission: Container["permission"] = "view"): Container {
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
        permission,
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        sourceCreatedAt: null,
        sourceUpdatedAt: null,
        deletedAt: null
    };
}

function changed(containerId: string, change: string, parentId: string | null = null): void {
    for (const listener of listeners) {
        listener({ channel: "system", type: "containerChanged", containerId, parentId, change });
    }
}

beforeEach(() => {
    vi.useFakeTimers();
    // The shared folder, two levels beneath it, and a row elsewhere that has nothing to do with it.
    cache(container("shared", "root"));
    cache(container("child", "shared"));
    cache(container("grandchild", "child"));
    cache(container("elsewhere", "root"));
    getContainers.mockImplementation(async (ids: readonly string[]) => {
        const found = new Map<string, unknown>();
        for (const id of ids) {
            const held = containersById.get(id)!;
            found.set(id, { ...held, permission: "edit" });
        }
        return found;
    });
});

afterEach(() => {
    vi.useRealTimers();
    containersById.clear();
    getContainers.mockReset();
});

describe("a grant changed on a folder", () => {
    it("asks again about every row held beneath it, and takes the level it answers", async () => {
        changed("shared", "aclChanged");
        await vi.advanceTimersByTimeAsync(300);

        expect(getContainers).toHaveBeenCalledTimes(1);
        expect([...getContainers.mock.calls[0]![0]].sort()).toEqual(["child", "grandchild"]);
        expect(getContainers.mock.calls[0]![1]).toMatchObject({ background: true });
        expect(containersById.get("child")?.permission).toBe("edit");
        expect(containersById.get("grandchild")?.permission).toBe("edit");
        expect(containersById.get("elsewhere")?.permission).toBe("view");
    });

    it("asks once for a burst of grants, not once per grant", async () => {
        changed("shared", "aclChanged");
        changed("child", "aclChanged");
        changed("shared", "aclChanged");
        await vi.advanceTimersByTimeAsync(300);

        expect(getContainers).toHaveBeenCalledTimes(1);
    });

    it("drops a row beneath it that is no longer this reader's", async () => {
        getContainers.mockImplementation(async () => new Map([["child", { ...container("child", "shared") }]]));
        changed("shared", "aclChanged");
        await vi.advanceTimersByTimeAsync(300);

        expect(containersById.has("child")).toBe(true);
        expect(containersById.has("grandchild")).toBe(false);
    });

    it("does the same for a move, which can carry a subtree into or out of a share", async () => {
        changed("shared", "moved", "root");
        await vi.advanceTimersByTimeAsync(300);

        expect(getContainers).toHaveBeenCalledTimes(1);
    });

    it("asks nothing for a change that cannot move anybody's level, or when nothing is held beneath", async () => {
        changed("shared", "updated", "root");
        changed("grandchild", "aclChanged");
        await vi.advanceTimersByTimeAsync(300);

        expect(getContainers).not.toHaveBeenCalled();
    });
});
