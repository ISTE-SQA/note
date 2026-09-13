import { ApiRequestError } from "@/lib/api";
import { containerAvailable, findContainers, resetCopy } from "@/state/containers";
import type { ClientMessage, Container } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Whether an embed has anything to draw, which hosts act on.
 *
 * "unavailable" makes an invitation fall back to its `.ics` and a calendar card close itself, so it
 * may only be said of a container that is really not there for this reader. Before this, a socket that
 * closed before the copy levelled — a reconnect whose token refresh failed on a dead network — and a
 * failed read in the export shell both came back as "not there".
 */
const { sent, listeners, scope, state } = await vi.hoisted(async () => {
    const { ref } = await import("vue");
    return {
        sent: [] as ClientMessage[],
        listeners: [] as ((message: unknown) => void)[],
        scope: ref<string | undefined>(undefined),
        state: ref<"open" | "closed" | "reconnecting">("open")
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

function container(id: string, parentId: string | null): Container {
    return {
        id,
        type: "calendar-event",
        pluginId: "dev.note.calendar",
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
        deletedAt: null
    } as Container;
}

function push(rows: Container[], complete: boolean): void {
    for (const listener of listeners) {
        listener({
            channel: "sync",
            type: "containers",
            rows,
            removed: [],
            documents: [],
            references: [],
            watermark: 1,
            complete
        });
    }
}

/** Whether a promise has settled, without waiting for it to. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
    let done = false;
    void promise.then(
        () => (done = true),
        () => (done = true)
    );
    for (let turn = 0; turn < 5; turn += 1) {
        await Promise.resolve();
    }
    return done;
}

beforeEach(() => {
    resetCopy();
    sent.length = 0;
    scope.value = undefined;
    state.value = "open";
    getContainer.mockReset();
});

afterEach(() => resetCopy());

describe("an embed's availability", () => {
    it("is yes the moment the row lands", async () => {
        const asked = containerAvailable("event");
        push([container("event", "root")], false);
        await expect(asked).resolves.toBe(true);
    });

    it("is no once the copy is level without it", async () => {
        const asked = containerAvailable("gone");
        push([container("root", null)], true);
        await expect(asked).resolves.toBe(false);
    });

    it("is not decided by a socket that closed before the copy levelled", async () => {
        const asked = containerAvailable("event");
        state.value = "closed";
        expect(await settled(asked)).toBe(false);

        // The socket comes back and the copy carries it.
        state.value = "open";
        push([container("event", "root")], true);
        await expect(asked).resolves.toBe(true);
    });

    it("is no for a refusal in the export shell", async () => {
        scope.value = "event";
        getContainer.mockRejectedValue(new ApiRequestError("not_found", "Not found", 404));
        await expect(containerAvailable("event")).resolves.toBe(false);
    });

    it("is no answer at all when the export shell's read fails", async () => {
        scope.value = "event";
        getContainer.mockRejectedValue(new ApiRequestError("network", "Failed to fetch", 0));
        await expect(containerAvailable("event")).rejects.toThrow(/fetch/);
    });
});

describe("the batch a plugin reads absence from", () => {
    it("does not leave an id out because the socket closed before the copy levelled", async () => {
        const asked = findContainers(["event"]);
        state.value = "closed";
        expect(await settled(asked)).toBe(false);

        state.value = "open";
        push([container("event", "root")], true);
        await expect(asked).resolves.toEqual(new Map([["event", container("event", "root")]]));
    });
});
