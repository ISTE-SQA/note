// @vitest-environment jsdom
import type { Layout, ViewGroup } from "@note/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A saved workspace's answer from the server must not rewind what was done in it since (`adopt`).
 *
 * "when I click on a notification which is opened in another workspace, it switches to the correct
 * workspace there but not the correct tab" (2026-10-09). `openWhereShown` switches and then activates
 * the tab in the same tick; the switch's PATCH answers inside the save debounce, and the draft of the
 * workspace — the arrangement as last written, with the old tab in front — used to be put back over
 * the one on screen. Only a *saved* workspace with a draft did it, which is why a fresh window with
 * unsaved workspaces never showed it.
 */

const userId = "user-1";
const groupId = "01a0f000-0000-7000-8000-0000000000b1";

function layout(activeTabId: string): Layout {
    return {
        nodes: [
            {
                id: "pane",
                parentId: null,
                direction: null,
                size: 1,
                tabs: [
                    {
                        id: "tab-target",
                        containerId: "01a0f000-0000-7000-8000-0000000000c1",
                        kind: "start",
                        preview: false
                    },
                    {
                        id: "tab-other",
                        containerId: "01a0f000-0000-7000-8000-0000000000c2",
                        kind: "start",
                        preview: false
                    }
                ],
                activeTabId
            }
        ],
        activeNodeId: "pane"
    };
}

function saved(overrides: Partial<ViewGroup> = {}): ViewGroup {
    const at = "2026-10-09T08:00:00.000Z";
    return {
        id: groupId,
        name: "Chat",
        icon: null,
        color: null,
        pinned: true,
        open: true,
        sortKey: "a",
        folder: null,
        layout: layout("tab-other"),
        lastActiveAt: at,
        createdAt: at,
        updatedAt: at,
        ...overrides
    };
}

/** What the server lists: the saved workspace, open unless a test says otherwise. */
let listed: () => ViewGroup = () => saved();

/** Held open so the test decides when the switch's PATCH answers — inside the debounce, as it does. */
let answerPatch: (group: ViewGroup) => void = () => {};
const updateViewGroup = vi.fn(
    () =>
        new Promise<ViewGroup>((resolve) => {
            answerPatch = resolve;
        })
);

vi.mock("@/state/auth", () => ({
    api: {
        listViewGroups: () => Promise.resolve([listed()]),
        updateViewGroup: (...args: unknown[]) => updateViewGroup(...(args as []))
    },
    currentUser: { value: { id: "user-1" } }
}));
vi.mock("@/lib/connection", () => ({ connection: { on: () => () => {}, state: { value: "open" } } }));
vi.mock("@/lib/shell-events", () => ({ shellEvents: { on: () => () => {}, emit: () => {} } }));
vi.mock("@/state/compact", () => ({ compact: { value: false } }));
vi.mock("@/state/container-search", () => ({ retainContainerSearches: () => {} }));
vi.mock("vue-sonner", () => ({ toast: { error: () => {}, info: () => {}, success: () => {} } }));

afterEach(() => {
    listed = () => saved();
    vi.useRealTimers();
    localStorage.clear();
    updateViewGroup.mockClear();
});

describe("switching to a saved workspace and activating a tab in it", () => {
    it("keeps the tab when the switch's answer arrives before the arrangement is written", async () => {
        // The draft this browser holds for it: clicked around in since it was saved, the other tab in
        // front — an ordinary saved workspace.
        localStorage.setItem(`note.workspace-drafts.${userId}`, JSON.stringify({ [groupId]: layout("tab-other") }));
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        vi.setSystemTime(new Date("2026-10-09T12:00:00.000Z"));
        const store = await import("@/state/layout");
        await store.ensureViewGroupsLoaded();
        store.newWorkspacePage();

        // What `openWhereShown` does, in this order and in one go.
        await store.activateViewGroup(groupId);
        store.focusPane("pane");
        store.activateTab("pane", "tab-target");
        expect(updateViewGroup).toHaveBeenCalledWith(groupId, { active: true });

        answerPatch(saved({ lastActiveAt: "2026-10-09T12:00:00.000Z" }));
        await vi.advanceTimersByTimeAsync(0);
        expect(store.activeTabId.value).toBe("tab-target");

        // And the arrangement written once the debounce ends is that one, not the draft it replaced.
        await vi.advanceTimersByTimeAsync(1000);
        expect(store.activeTabId.value).toBe("tab-target");
        const drafts = JSON.parse(localStorage.getItem(`note.workspace-drafts.${userId}`) ?? "{}") as Record<
            string,
            Layout
        >;
        expect(drafts[groupId]?.nodes[0]?.activeTabId).toBe("tab-target");
    });

    /*
     * The same click about a saved workspace nobody has open (2026-10-10): `openWhereShown` now finds
     * the chat client in one, and opening it is the same switch with `open` in the PATCH. Its working
     * layout is the saved one, there being no draft, and the tab must survive that answer too.
     */
    it("opens a closed saved workspace and keeps the tab when the answer arrives", async () => {
        vi.resetModules();
        listed = () => saved({ open: false });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        vi.setSystemTime(new Date("2026-10-10T12:00:00.000Z"));
        const store = await import("@/state/layout");
        await store.ensureViewGroupsLoaded();
        expect(store.activeGroup.value).toBeUndefined();
        expect(store.openGroups.value).toEqual([]);

        await store.activateViewGroup(groupId);
        store.focusPane("pane");
        store.activateTab("pane", "tab-target");
        expect(updateViewGroup).toHaveBeenCalledWith(groupId, { open: true, active: true });
        expect(store.openGroups.value.map((group) => group.id)).toEqual([groupId]);

        answerPatch(saved({ lastActiveAt: "2026-10-10T12:00:00.000Z" }));
        await vi.advanceTimersByTimeAsync(1000);
        expect(store.activeGroup.value?.id).toBe(groupId);
        expect(store.activeTabId.value).toBe("tab-target");
    });
});
