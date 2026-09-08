import { childrenOf, ensureContainer, findContainer, loadRoots, resetCopy, roots } from "@/state/containers";
import type { ClientMessage, Container } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The tree, read out of the copy the socket delivers rather than fetched a level at a time (ADR 0141).
 *
 * What these pin is the half of that decision a test can hold on to: that a read is a lookup, that a
 * container absent from the copy is absent rather than a 404, and that the one reader which still has
 * to ask — a shell scoped to a single container by a render token — still can.
 */
const { sent, listeners, scope, state } = await vi.hoisted(async () => {
    const { ref } = await import("vue");
    return {
        sent: [] as ClientMessage[],
        listeners: [] as ((message: unknown) => void)[],
        scope: ref<string | undefined>(undefined),
        state: ref<"open" | "closed">("open")
    };
});

const getContainer = vi.fn(async (_id: string) => undefined as unknown as Container);

vi.mock("@/state/auth", () => ({
    api: { getContainer: (id: string) => getContainer(id) },
    currentUser: { value: { id: "me" } }
}));
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/lib/connection", () => ({
    connection: {
        on: (listener: (message: unknown) => void) => {
            listeners.push(listener);
            return () => {};
        },
        state,
        scope,
        send: (message: ClientMessage) => sent.push(message)
    }
}));
vi.mock("vue-sonner", () => ({ toast: { error: () => {}, success: () => {} } }));

function container(id: string, parentId: string | null, extra: Partial<Container> = {}): Container {
    return {
        id,
        type: "directory",
        pluginId: "dev.note.directory",
        parentId,
        sortKey: id,
        title: id,
        icon: null,
        color: null,
        ownerId: "me",
        config: null,
        linkTo: null,
        hasChildren: false,
        permission: "admin",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        deletedAt: null,
        ...extra
    } as Container;
}

function push(rows: Container[], complete = true): void {
    for (const listener of listeners) {
        listener({ channel: "sync", type: "containers", rows, removed: [], documents: [], watermark: 1, complete });
    }
}

beforeEach(() => {
    resetCopy();
    sent.length = 0;
    scope.value = undefined;
    state.value = "open";
    getContainer.mockClear();
});

afterEach(() => resetCopy());

describe("a tree read out of the copy", () => {
    it("puts this account's own root first, and the roots other people shared after it", async () => {
        const waiting = loadRoots();
        push([
            container("shared-b", null, { ownerId: "someone", sortKey: "b" }),
            container("mine", null, { sortKey: "z" }),
            container("shared-a", null, { ownerId: "someone", sortKey: "a" })
        ]);
        await waiting;

        // Not the order the rows arrived in and not the sort key's either: the private root is the
        // surface the tree sits on, so it leads whatever its title. That order used to come from
        // `GET /api/containers/roots` and is reconstructed here.
        expect(roots.value.map((root) => root.id)).toEqual(["mine", "shared-a", "shared-b"]);
    });

    it("answers a level from the rows it holds, in the order a listing would have", async () => {
        const waiting = loadRoots();
        push([
            container("root", null),
            container("second", "root", { sortKey: "b" }),
            container("first", "root", { sortKey: "a" })
        ]);
        await waiting;

        expect(childrenOf("root").map((child) => child.id)).toEqual(["first", "second"]);
    });

    it("takes a container that is not in the copy as absent, without asking anybody", async () => {
        const waiting = loadRoots();
        push([container("root", null)]);
        await waiting;

        // The whole readable set is here, so "not in the map" is a statement rather than a guess —
        // and it arrives as an absence rather than as the 404 the platform answers both "gone" and
        // "not yours" with.
        await expect(findContainer("never-heard-of")).resolves.toBeUndefined();
        await expect(ensureContainer("never-heard-of")).rejects.toThrow(/not available/);
        expect(getContainer).not.toHaveBeenCalled();
    });

    it("waits for the copy before calling a container absent", async () => {
        // The bug this pins: a tab restored at startup, or the route the shell boots on, asks before
        // the first batch has landed. "Not in the map" and "not in the map yet" are the same shape,
        // and answering the second as though it were the first reported a perfectly good container as
        // unavailable — and `openContainer` went as far as dropping it from the shortlist for it.
        const asked = ensureContainer("still-coming");
        const found = findContainer("still-coming");

        // Asked for by the read itself: a tab can be restored before the sidebar is mounted, so
        // nothing else has started the copy yet.
        expect(sent).toEqual([{ channel: "sync", type: "containersSince", since: 0 }]);

        push([container("root", null), container("still-coming", "root")]);

        await expect(asked).resolves.toMatchObject({ id: "still-coming" });
        await expect(found).resolves.toMatchObject({ id: "still-coming" });
    });

    it("stops waiting when the socket closes, rather than hanging on a copy nobody will finish", async () => {
        state.value = "closed";
        await expect(findContainer("never")).resolves.toBeUndefined();
    });

    it("reads its one container over HTTP when the socket is scoped to it", async () => {
        // A render token's shell (ADR 0006). `containersSince` is refused for it outright, so this is
        // the one reader in the product for which a container read is still a request.
        scope.value = "the-one";
        getContainer.mockResolvedValue(container("the-one", null));

        await loadRoots();
        expect(sent).toEqual([]);

        await expect(ensureContainer("the-one")).resolves.toMatchObject({ id: "the-one" });
        expect(getContainer).toHaveBeenCalledWith("the-one");
    });
});
