import type { Container, Notification } from "@note/protocol";
import { ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A notification marked "read when opened" is read when what it is about is on screen — the container,
 * or the parent that shows it, but not a folder that merely lists it (ADR 0235).
 *
 * What this answers: a question the assistant asked in an agent chat was read the moment the folder the
 * chat lives in was the tab in front, which is a list of titles, not the conversation.
 */

// A window in front: visible and focused. Set before the module reads it at load.
vi.stubGlobal("window", { addEventListener: () => {} });
vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => true, addEventListener: () => {} });

const FOLDER = "01912f00-0000-7000-8000-0000000000f0";
const ROOM = "01912f00-0000-7000-8000-0000000000f1";
const CHAT = "01912f00-0000-7000-8000-0000000000c1";
const MESSAGE = "01912f00-0000-7000-8000-0000000000c2";

const list = ref<Notification[]>([]);
const shown = ref(new Set<string>());
const markRead = vi.fn(async () => true);
const byId = new Map<string, Partial<Container>>([
    [FOLDER, { id: FOLDER, type: "directory", parentId: null }],
    [ROOM, { id: ROOM, type: "rocketchat-room", parentId: null }],
    [CHAT, { id: CHAT, type: "chat", parentId: FOLDER }],
    [MESSAGE, { id: MESSAGE, type: "rocketchat-message", parentId: ROOM }]
]);

vi.mock("@/state/notifications", () => ({ notifications: list, markRead }));
vi.mock("@/state/auth", () => ({ api: { getContainers: vi.fn(async () => new Map()) } }));
vi.mock("@/state/containers", () => ({ containersById: byId }));
vi.mock("@/state/layout", () => ({ onScreenContainerIds: shown }));
vi.mock("@/lib/connection", () => ({ connection: { state: ref("open") } }));

const { readWhenOpened } = await import("@/state/notification-attention");

function about(containerId: string): Notification {
    return {
        id: `01912f00-0000-7000-8000-${containerId.slice(-12)}`.replace(/.$/, "a"),
        source: "workflow:01912f00-0000-7000-8000-0000000000ee",
        kind: "workflow.notify",
        containerId,
        title: "Something",
        body: null,
        icon: null,
        color: null,
        actions: [],
        count: 1,
        readAt: null,
        readWhenOpened: true,
        createdAt: "2026-12-18T10:00:00.000Z",
        updatedAt: "2026-12-18T10:00:00.000Z"
    };
}

/** Runs the reader over one notification with `ids` on screen, and answers whether it read it. */
async function readWith(notification: Notification, ids: string[]): Promise<boolean> {
    list.value = [notification];
    shown.value = new Set(ids);
    const stop = readWhenOpened();
    await vi.advanceTimersByTimeAsync(400);
    stop();
    return markRead.mock.calls.some((call) => (call as unknown as [string[]])[0].includes(notification.id));
}

beforeEach(() => {
    vi.useFakeTimers();
    markRead.mockClear();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("a notification read by looking", () => {
    it("is read when its own container is in front", async () => {
        expect(await readWith(about(CHAT), [CHAT])).toBe(true);
    });

    it("is read when the parent that shows it is in front — a message in its room", async () => {
        expect(await readWith(about(MESSAGE), [ROOM])).toBe(true);
    });

    it("is not read when only the folder it is in is in front", async () => {
        expect(await readWith(about(CHAT), [FOLDER])).toBe(false);
    });

    it("is not read when nothing about it is on screen", async () => {
        expect(await readWith(about(CHAT), [])).toBe(false);
    });
});
