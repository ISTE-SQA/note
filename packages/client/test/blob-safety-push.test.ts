import "@/state/plugins/platform-apis";
import type { ServerMessage } from "@note/protocol";
import { describe, expect, it, vi } from "vitest";

/**
 * A blob marked safe in another of this person's windows or devices (`notify/blobSafetyChanged`,
 * 2026-12-14) is announced to this window's plugins as `blob.safetyChanged`, exactly as a change made
 * here is — the file's own pane and its card elsewhere stop asking at the same moment.
 */

const { listeners, emitted } = vi.hoisted(() => ({
    listeners: [] as ((message: ServerMessage) => void)[],
    emitted: [] as [string, unknown][]
}));

vi.mock("@/lib/connection", () => ({
    connection: {
        on: (listener: (message: ServerMessage) => void) => {
            listeners.push(listener);
            return () => {};
        },
        state: { value: "open" }
    }
}));
vi.mock("@/lib/shell-events", () => ({
    shellEvents: { on: () => () => {}, emit: (name: string, payload: unknown) => emitted.push([name, payload]) }
}));
vi.mock("@/state/auth", () => ({ api: {} }));
vi.mock("@/state/containers", () => ({}));

const blobId = "018f0c6e-0000-7000-8000-0000000000b1";

describe("a safety change pushed from another window", () => {
    it("is announced to this window's plugins", () => {
        for (const listener of listeners) {
            listener({ channel: "notify", type: "blobSafetyChanged", blobId, safety: "safe" });
            listener({ channel: "notify", type: "userChanged" });
        }
        expect(emitted).toEqual([["blob.safetyChanged", { blobId, safety: "safe" }]]);
    });
});
