import type { Container, ViewGroup } from "@note/protocol";
import type * as Navigate from "@/components/search/navigate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Where a notification lands (`openWhereShown`): a tab that can already show what it is about, in
 * whichever open workspace has one, then in a saved workspace nobody has open, before a new tab in the
 * workspace in front.
 */

const byId = new Map<string, Container>();
const ancestry = new Map<string, Container[]>();
const openInLayout = vi.fn();
const activateViewGroup = vi.fn((id: string) => {
    activeGroup.value = groups.find((group) => group.id === id);
    return Promise.resolve();
});
const activateTab = vi.fn();
const activeGroup: { value: ViewGroup | undefined } = { value: undefined };
let groups: ViewGroup[] = [];
let saved: ViewGroup[] = [];

vi.mock("@/state/containers", () => ({
    findContainer: (id: string) => Promise.resolve(byId.get(id)),
    loadAncestors: (id: string) => Promise.resolve(ancestry.get(id) ?? []),
    select: () => {}
}));
vi.mock("@/state/container-types", () => ({
    anythingCapturesOpen: { value: true },
    capturesOpen: (type: string | undefined) => type === "chat-server"
}));
vi.mock("@/state/layout", () => ({
    ensureViewGroupsLoaded: () => Promise.resolve(),
    openInLayout: (...args: unknown[]) => openInLayout(...args),
    activateViewGroup: (id: string) => activateViewGroup(id),
    activateTab: (...args: unknown[]) => activateTab(...args),
    focusPane: () => {},
    activeGroup,
    openGroups: {
        get value() {
            return groups;
        }
    },
    savedGroups: {
        get value() {
            return saved;
        }
    }
}));
vi.mock("@/router", () => ({ router: { currentRoute: { value: { name: "shell" } }, push: () => {} } }));
vi.mock("@/state/recents", () => ({ rememberOpened: () => {}, forgetOpened: () => {} }));
vi.mock("vue-sonner", () => ({ toast: { error: () => {} } }));
vi.mock("@/lib/logger", () => ({ logger: { warn: () => {}, error: () => {}, info: () => {} } }));

let openWhereShown: typeof Navigate.openWhereShown;

function tree(...path: [id: string, type: string][]): void {
    const rows: Container[] = [];
    for (const [id, type] of path) {
        const row = { id, type, title: id, parentId: rows.at(-1)?.id ?? null, linkTo: null } as unknown as Container;
        byId.set(id, row);
        ancestry.set(id, [...rows]);
        rows.push(row);
    }
}

/** A workspace with one pane holding a tab per container id. */
function workspace(id: string, lastActiveAt: string, ...containers: string[]): ViewGroup {
    const tabs = containers.map((containerId) => ({ id: `${id}-${containerId}`, containerId }));
    return {
        id,
        open: true,
        lastActiveAt,
        layout: {
            nodes: [{ id: `${id}-pane`, parentId: null, direction: null, tabs, activeTabId: tabs[0]?.id ?? null }]
        }
    } as unknown as ViewGroup;
}

/** A saved workspace nobody has open: in the rail, not among the open ones. */
function closedSaved(id: string, lastActiveAt: string, ...containers: string[]): ViewGroup {
    return { ...workspace(id, lastActiveAt, ...containers), open: false, pinned: true };
}

beforeEach(async () => {
    vi.resetModules();
    ({ openWhereShown } = await import("@/components/search/navigate"));
    tree(["server", "chat-server"], ["room", "chat-room"], ["message", "chat-message"]);
    tree(["page", "document"]);
});

afterEach(() => {
    byId.clear();
    ancestry.clear();
    groups = [];
    saved = [];
    activeGroup.value = undefined;
    openInLayout.mockReset();
    activateViewGroup.mockClear();
    activateTab.mockReset();
});

describe("openWhereShown", () => {
    it("switches to the workspace whose chat client can show the message", async () => {
        groups = [
            workspace("work", "2026-09-24T10:00:00Z", "page"),
            workspace("chat", "2026-09-24T09:00:00Z", "server")
        ];
        activeGroup.value = groups[0];
        await openWhereShown("message");
        expect(activateViewGroup).toHaveBeenCalledWith("chat");
        expect(activateTab).toHaveBeenCalledWith("chat-pane", "chat-server");
        expect(openInLayout).not.toHaveBeenCalled();
    });

    it("prefers the workspace in front when it can show it too", async () => {
        groups = [
            workspace("chat", "2026-09-24T10:00:00Z", "server"),
            workspace("work", "2026-09-24T09:00:00Z", "server")
        ];
        activeGroup.value = groups[1];
        await openWhereShown("message");
        expect(activateViewGroup).not.toHaveBeenCalled();
        expect(activateTab).toHaveBeenCalledWith("work-pane", "work-server");
    });

    it("prefers the container's own tab over an application above it", async () => {
        groups = [workspace("work", "2026-09-24T10:00:00Z", "server", "message")];
        activeGroup.value = groups[0];
        await openWhereShown("message");
        expect(activateTab).toHaveBeenCalledWith("work-pane", "work-message");
    });

    it("opens as usual when no open tab can show it", async () => {
        groups = [workspace("work", "2026-09-24T10:00:00Z", "page")];
        activeGroup.value = groups[0];
        await openWhereShown("message");
        expect(activateViewGroup).not.toHaveBeenCalled();
        expect(openInLayout.mock.calls.map((call) => call[0])).toEqual(["server"]);
    });

    it("does not treat a room's tab as able to show a message in it", async () => {
        groups = [
            workspace("work", "2026-09-24T10:00:00Z", "page"),
            workspace("other", "2026-09-24T09:00:00Z", "room")
        ];
        activeGroup.value = groups[0];
        await openWhereShown("message");
        expect(activateViewGroup).not.toHaveBeenCalled();
        expect(openInLayout.mock.calls.map((call) => call[0])).toEqual(["server"]);
    });
});

describe("openWhereShown with a saved workspace that is not open", () => {
    it("opens the saved workspace whose chat client can show the message", async () => {
        groups = [workspace("work", "2026-09-24T10:00:00Z", "page")];
        saved = [closedSaved("chat", "2026-09-20T10:00:00Z", "server")];
        activeGroup.value = groups[0];
        await openWhereShown("message");
        expect(activateViewGroup).toHaveBeenCalledWith("chat");
        expect(activateTab).toHaveBeenCalledWith("chat-pane", "chat-server");
        expect(openInLayout).not.toHaveBeenCalled();
    });

    it("opens it from the new-workspace page, with nothing open at all", async () => {
        saved = [closedSaved("chat", "2026-09-20T10:00:00Z", "server")];
        await openWhereShown("message");
        expect(activateViewGroup).toHaveBeenCalledWith("chat");
        expect(activateTab).toHaveBeenCalledWith("chat-pane", "chat-server");
        expect(openInLayout).not.toHaveBeenCalled();
    });

    it("still prefers an open workspace that can show it", async () => {
        groups = [
            workspace("work", "2026-09-24T10:00:00Z", "page"),
            workspace("other", "2026-09-23T10:00:00Z", "server")
        ];
        saved = [closedSaved("chat", "2026-09-24T11:00:00Z", "server")];
        activeGroup.value = groups[0];
        await openWhereShown("message");
        expect(activateViewGroup).toHaveBeenCalledWith("other");
        expect(activateTab).toHaveBeenCalledWith("other-pane", "other-server");
    });

    it("prefers the one holding the container itself over a newer one holding its application", async () => {
        saved = [
            closedSaved("client", "2026-09-24T10:00:00Z", "server"),
            closedSaved("kept", "2026-09-01T10:00:00Z", "message")
        ];
        await openWhereShown("message");
        expect(activateViewGroup).toHaveBeenCalledWith("kept");
        expect(activateTab).toHaveBeenCalledWith("kept-pane", "kept-message");
    });

    it("takes the most recently used among equally good ones, and the rail's order on a tie", async () => {
        saved = [
            closedSaved("older", "2026-09-20T10:00:00Z", "server"),
            closedSaved("newer", "2026-09-22T10:00:00Z", "server"),
            closedSaved("tied", "2026-09-22T10:00:00Z", "server")
        ];
        await openWhereShown("message");
        expect(activateViewGroup).toHaveBeenCalledWith("newer");
        expect(activateTab).toHaveBeenCalledWith("newer-pane", "newer-server");
    });

    it("opens as usual when no saved workspace can show it either", async () => {
        groups = [workspace("work", "2026-09-24T10:00:00Z", "page")];
        saved = [
            closedSaved("docs", "2026-09-20T10:00:00Z", "page"),
            closedSaved("rooms", "2026-09-20T10:00:00Z", "room")
        ];
        activeGroup.value = groups[0];
        await openWhereShown("message");
        expect(activateViewGroup).not.toHaveBeenCalled();
        expect(openInLayout.mock.calls.map((call) => call[0])).toEqual(["server"]);
    });
});
