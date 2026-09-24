import type { Container, ViewGroup } from "@note/protocol";
import type * as Navigate from "@/components/search/navigate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Where a notification lands (`openWhereShown`): a tab that can already show what it is about, in
 * whichever open workspace has one, before a new tab in the workspace in front.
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
