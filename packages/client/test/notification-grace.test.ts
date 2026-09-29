import type { Notification } from "@note/protocol";
import { ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A system notification waits a moment before it is said out loud, and is not said if it has been read
 * or dismissed on any device by then (`notification-attention.ts`, `GRACE_MS`).
 *
 * What this answers: a message arriving in a room somebody had open on their laptop rang their phone,
 * half a chime before the laptop's read reached it.
 */

const list = ref<Notification[]>([]);

vi.mock("@/state/notifications", () => ({ notifications: list, markRead: vi.fn() }));
vi.mock("@/state/auth", () => ({ api: { getContainers: vi.fn(async () => new Map()) } }));
vi.mock("@/state/containers", () => ({ containersById: new Map() }));
vi.mock("@/state/layout", () => ({ onScreenContainerIds: ref(new Set<string>()) }));
vi.mock("@/lib/connection", () => ({ connection: { state: ref("open") } }));

const { announceUnlessSeen, GRACE_MS } = await import("@/state/notification-attention");

function note(overrides: Partial<Notification> = {}): Notification {
    return {
        id: "01912f00-0000-7000-8000-0000000000a1",
        source: "chat",
        kind: "rocketchat.message",
        containerId: "01912f00-0000-7000-8000-000000000001",
        title: "Anna",
        body: "Lunch?",
        icon: null,
        color: null,
        actions: [],
        count: 1,
        readAt: null,
        createdAt: "2026-09-29T10:00:00.000Z",
        updatedAt: "2026-09-29T10:00:00.000Z",
        ...overrides
    };
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("a notification on a device nobody is looking at", () => {
    it("is said once the grace has passed, if nobody has read it", async () => {
        const arrived = note();
        list.value = [arrived];
        const said = vi.fn();
        const deciding = announceUnlessSeen(arrived, said);
        await vi.advanceTimersByTimeAsync(GRACE_MS - 100);
        expect(said).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(200);
        await deciding;
        expect(said).toHaveBeenCalledOnce();
    });

    it("is not said when it was read on another device meanwhile", async () => {
        const arrived = note();
        list.value = [arrived];
        const said = vi.fn();
        const deciding = announceUnlessSeen(arrived, said);
        list.value = [{ ...arrived, readAt: "2026-09-29T10:00:01.000Z" }];
        await vi.advanceTimersByTimeAsync(GRACE_MS + 100);
        await deciding;
        expect(said).not.toHaveBeenCalled();
    });

    it("is not said when it was dismissed meanwhile", async () => {
        const arrived = note();
        list.value = [arrived];
        const said = vi.fn();
        const deciding = announceUnlessSeen(arrived, said);
        list.value = [];
        await vi.advanceTimersByTimeAsync(GRACE_MS + 100);
        await deciding;
        expect(said).not.toHaveBeenCalled();
    });
});
