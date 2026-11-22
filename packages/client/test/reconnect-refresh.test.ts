import { adopt } from "@/state/containers";
import { containersById } from "@/state/containers/cache";
import { loadRoots } from "@/state/containers/levels";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Container } from "@note/protocol";

/**
 * What a reconnect costs.
 *
 * Everything the tree holds without a listing behind it has to be re-asked, because the change frames
 * that would have said so went nowhere while the socket was down. That set grows with how long a
 * window has been open, and the moment it is asked about is the moment the network has only just come
 * back — so this is about the shape of the question, not about whether to ask it.
 */

// `vi.mock` factories are hoisted above every `const` in the file, so everything they close over has
// to be hoisted with them — including the socket's own ref, which is what the store watches.
const { getContainer, getContainers, socketState } = await vi.hoisted(async () => {
    const { ref } = await import("vue");
    return {
        getContainer: vi.fn(async (_id: string) => undefined as unknown),
        getContainers: vi.fn(async (_ids: readonly string[]) => new Map<string, unknown>()),
        socketState: ref<"open" | "closed">("open")
    };
});

/** Ids the server will not hand back: deleted, or shared out from under this account. */
const gone = new Set<string>();

vi.mock("@/state/auth", () => ({
    api: {
        listChildren: async () => ({ items: [], nextCursor: null }),
        listRoots: async () => [],
        getContainer: (id: string) => getContainer(id),
        getContainers: (ids: readonly string[]) => getContainers(ids)
    },
    currentUser: { value: undefined }
}));
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/lib/connection", async () => {
    const { ref } = await import("vue");
    return { connection: { on: () => () => {}, state: socketState, scope: ref(undefined) } };
});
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

/**
 * A reconnect is the transition into `open`, and only from something that was not open — and only
 * once the roots have been loaded, which is the watcher's own guard against reloading a tree that was
 * never drawn. **The first `open` is not a reconnect** (the roots are usually listed before the socket
 * finishes its handshake), so the first test primes it.
 */
let primed = false;

async function reconnect(): Promise<void> {
    await loadRoots();
    if (!primed) {
        primed = true;
        socketState.value = "closed";
        await Promise.resolve();
        socketState.value = "open";
        await Promise.resolve();
    }
    socketState.value = "closed";
    await Promise.resolve();
    socketState.value = "open";
    // The watcher's body is async and awaits the roots and every open level before the orphans.
    for (let tick = 0; tick < 40; tick += 1) {
        await Promise.resolve();
    }
}

/** The orphans are re-checked a while after the reconnect, not during it (2026-11-21). */
async function settle(): Promise<void> {
    await vi.advanceTimersByTimeAsync(8_000);
    for (let tick = 0; tick < 40; tick += 1) {
        await Promise.resolve();
    }
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    getContainers.mockImplementation(async (ids: readonly string[]) => {
        const found = new Map<string, unknown>();
        for (const id of ids) {
            if (!gone.has(id)) {
                found.set(id, container(id, "parent"));
            }
        }
        return found;
    });
});

afterEach(() => {
    vi.useRealTimers();
    containersById.clear();
    gone.clear();
    getContainer.mockClear();
    getContainers.mockReset();
});

describe("refreshing the tree after a reconnect", () => {
    it("asks about every orphan in one request rather than one each", async () => {
        // The shape that produces them: cached containers whose parent has never been listed — a tab
        // opened by its own link, anything under a collapsed row.
        adopt(["a", "b", "c", "d", "e"].map((id) => container(id, "parent")));

        await reconnect();
        await settle();

        expect(getContainers).toHaveBeenCalledTimes(1);
        expect([...(getContainers.mock.calls[0]?.[0] ?? [])].sort()).toEqual(["a", "b", "c", "d", "e"]);
        // The burst this replaces: five single `GET`s, sent together, at the moment the network has
        // only just come back.
        expect(getContainer).not.toHaveBeenCalled();
    });

    it("waits for the reconnect to settle, and sweeps once for several", async () => {
        adopt(["a", "b"].map((id) => container(id, "parent")));

        await reconnect();
        // A tap on a notification is what a phone does as it reconnects; its reads go first.
        expect(getContainers).not.toHaveBeenCalled();
        await reconnect();
        await settle();

        expect(getContainers).toHaveBeenCalledTimes(1);
    });

    it("drops an orphan the answer does not carry", async () => {
        adopt([container("kept", "parent"), container("revoked", "parent")]);
        gone.add("revoked");

        await reconnect();
        await settle();

        expect(containersById.has("kept")).toBe(true);
        // Absent from the batch is how "you may not read this any more" arrives (ADR 0059) — the same
        // information a 403 or a 404 carried, without the red line in the console.
        expect(containersById.has("revoked")).toBe(false);
    });

    it("forgets nothing when the request itself fails", async () => {
        adopt([container("a", "parent"), container("b", "parent")]);
        getContainers.mockRejectedValueOnce(new Error("the network went again"));

        await reconnect();
        await settle();

        // Absence is only an answer when the server answered. A reconnect that drops again says
        // nothing about who may read what, and reading it as "all gone" would empty the tree.
        expect(containersById.has("a")).toBe(true);
        expect(containersById.has("b")).toBe(true);
    });
});
