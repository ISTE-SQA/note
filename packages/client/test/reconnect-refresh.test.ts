import { containersById, findContainer, loadRoots, resetCopy } from "@/state/containers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientMessage, Container } from "@note/protocol";

/**
 * What a reconnect costs.
 *
 * It used to cost a burst: every open level re-listed, and then one batch read naming every container
 * the window held without a listing behind it — a set that grows with how long the window has been
 * open, sent at the exact moment the network has only just come back and the socket is about to
 * replay everything it missed.
 *
 * It costs one frame now (ADR 0141). The window says where its copy stands and the server decides
 * whether that is a question for the change feed or for the scan, which is a decision a client was
 * never in a position to make.
 */

// `vi.mock` factories are hoisted above every `const` in the file, so everything they close over has
// to be hoisted with them — including the socket's own ref, which is what the store watches.
const { sent, listeners, socketState } = await vi.hoisted(async () => {
    const { ref } = await import("vue");
    return {
        sent: [] as ClientMessage[],
        listeners: [] as ((message: unknown) => void)[],
        socketState: ref<"open" | "closed">("open")
    };
});

vi.mock("@/state/auth", () => ({ api: {}, currentUser: { value: undefined } }));
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/lib/connection", () => ({
    connection: {
        on: (listener: (message: unknown) => void) => {
            listeners.push(listener);
            return () => {};
        },
        state: socketState,
        scope: { value: undefined },
        send: (message: ClientMessage) => sent.push(message)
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

function push(rows: Container[], watermark: number, complete = true): void {
    for (const listener of listeners) {
        listener({
            channel: "sync",
            type: "containers",
            rows,
            removed: [],
            documents: [],
            references: [],
            watermark,
            complete
        });
    }
}

/**
 * The first time this window sees a socket come up. Not a reconnect, and the distinction matters: a
 * read that starts before the socket is open queues its frame and marks the copy wanted, and treating
 * the transition it was waiting for as a reconnect asked for a second full copy on every page load.
 */
async function connect(): Promise<void> {
    socketState.value = "closed";
    await Promise.resolve();
    socketState.value = "open";
    await Promise.resolve();
}

/** A reconnect is the same transition, after one that already happened. */
async function reconnect(): Promise<void> {
    await connect();
}

beforeEach(async () => {
    resetCopy();
    socketState.value = "open";
    // The transition every real session makes on its way up, which `resetCopy` has just forgotten.
    await connect();
    sent.length = 0;
});

afterEach(() => {
    resetCopy();
});

describe("a reconnect", () => {
    it("asks for the copy once, from nothing, when the tree is first drawn", async () => {
        const roots = loadRoots();
        await Promise.resolve();
        push([container("root", null)], 7);
        await roots;

        expect(sent).toEqual([{ channel: "sync", type: "containersSince", since: 0 }]);
    });

    it("asks once when two callers want a copy at the same moment", async () => {
        // The sidebar mounting and a tab being restored, neither knowing about the other. Two frames
        // meant two ACL scans and two full row sets, one after the other, on the path of first paint.
        const roots = loadRoots();
        const alsoWaiting = findContainer("something");
        await Promise.resolve();
        push([container("root", null)], 7);
        await roots;
        await alsoWaiting;

        expect(sent.filter((frame) => frame.type === "containersSince")).toHaveLength(1);
    });

    it("asks again from the watermark it last applied, rather than for everything", async () => {
        const roots = loadRoots();
        await Promise.resolve();
        push([container("root", null)], 7);
        await roots;
        sent.length = 0;

        await reconnect();
        await Promise.resolve();

        // The window holds everything up to 7, so that is the question. Asking `0` again would be a
        // second first copy for a gap that may be one row wide.
        expect(sent).toEqual([{ channel: "sync", type: "containersSince", since: 7 }]);
    });

    it("asks nothing of a socket the tree was never drawn on", async () => {
        await reconnect();
        await Promise.resolve();

        // Nothing has asked for a tree — an export shell, a tab that has not got past the login
        // screen — so a reconnect has nothing to bring up to date.
        expect(sent).toEqual([]);
    });

    it("does not treat the first connection as a reconnect", async () => {
        resetCopy();
        // A read that starts before the socket is up queues its frame and marks the copy wanted; the
        // transition it is waiting for must not then be read as "we dropped, ask again".
        const waiting = findContainer("something");
        await connect();
        await Promise.resolve();
        push([container("root", null)], 7);
        await waiting;

        expect(sent.filter((frame) => frame.type === "containersSince")).toHaveLength(1);
    });

    it("keeps what it holds across the gap, so the tree does not blink", async () => {
        const roots = loadRoots();
        await Promise.resolve();
        push([container("root", null), container("child", "root")], 7);
        await roots;

        await reconnect();

        // The rows stay put while the answer is on its way. Emptying the tree on a reconnect and
        // filling it again is a flash of nothing for a gap the person may not have noticed.
        expect(containersById.has("child")).toBe(true);
    });
});
