import "@/state/containers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";

/**
 * A browser tab asks for what it missed while its socket was down (ADR 0135 §6, 2026-12-14).
 *
 * Relisting the open levels kept the sidebar right and told no plugin anything, so a mail read on the
 * phone while the laptop slept stayed bold in the folder on screen. The tab now sends `containersSince`
 * from the position its last socket was told, and the answer reaches the plugins as catch-up nudges.
 */

const { socketState, scope, sent, link } = await vi.hoisted(async () => {
    const { ref } = await import("vue");
    return {
        socketState: ref<"open" | "closed">("closed"),
        scope: ref<string | undefined>(undefined),
        sent: [] as unknown[],
        link: { resumeFrom: undefined as number | undefined }
    };
});

vi.mock("@/state/auth", () => ({
    api: {
        listChildren: async () => ({ items: [], nextCursor: null }),
        listRoots: async () => [],
        getContainer: async () => undefined,
        getContainers: async () => new Map()
    },
    currentUser: { value: undefined }
}));
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/lib/connection", () => ({
    connection: {
        on: () => () => {},
        state: socketState,
        scope,
        get resumeFrom() {
            return link.resumeFrom;
        },
        send: (message: unknown) => sent.push(message)
    }
}));
vi.mock("vue-sonner", () => ({ toast: { error: () => {}, success: () => {} } }));

/** The socket going down and coming back, as the connection reports it. */
async function dropAndReturn(resumeFrom: number | undefined): Promise<void> {
    socketState.value = "closed";
    await nextTick();
    link.resumeFrom = resumeFrom;
    socketState.value = "open";
    await nextTick();
}

afterEach(() => {
    sent.length = 0;
    scope.value = undefined;
});

describe("catching up after a gap", () => {
    it("asks nothing on the first connection: there is no gap behind it", async () => {
        link.resumeFrom = undefined;
        socketState.value = "open";
        await nextTick();

        expect(sent).toEqual([]);
    });

    it("asks for the feed from where the last socket was told it stood", async () => {
        await dropAndReturn(4_200);

        expect(sent).toEqual([{ channel: "sync", type: "containersSince", since: 4_200 }]);
    });

    it("asks nothing when the last socket named no position: an older server, or a desktop window", async () => {
        await dropAndReturn(undefined);

        expect(sent).toEqual([]);
    });

    it("asks nothing on a render token's socket, which may not", async () => {
        scope.value = "01a00000-0000-7000-8000-000000000000";
        await dropAndReturn(4_200);

        expect(sent).toEqual([]);
    });
});
