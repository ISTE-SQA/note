import { shellEvents } from "@/lib/shell-events";
// A namespace import, unusually for this codebase: the store's own exports are `closeTab`,
// `moveTab`, `setSizes` and friends — the same names the pure module uses — and aliasing eight of
// them one by one reads far worse than `tree.` at the call site.
import * as tree from "@/lib/layout-tree";
import { compact } from "@/state/compact";
import { popViewStep } from "@/state/tab-history";
import { schedule } from "@/state/layout/persistence";
import {
    activeGroup,
    activeGroupId as activeId,
    activeLayout,
    activeTabId,
    forgetClosedTabs,
    groupsById
} from "@/state/layout/store";
import { closeViewGroup, ensureActive } from "@/state/layout/view-groups";
import type { Layout } from "@note/protocol";
import { computed, reactive, type ComputedRef } from "vue";

/**
 * View groups and the pane layout inside the active one (Note.md §6.1, §6.3), as a module-scope
 * singleton in the same style as `state/containers.ts`: plain refs, no store framework.
 *
 * The division of labour is the thing to keep in mind when changing this file. Every structural
 * decision lives in `lib/layout-tree.ts`, which is pure and tested; this module owns exactly three
 * concerns the tree functions must never learn about:
 *
 * - **Which group is active**, and what happens to a group that has just lost its last tab (§6.1).
 * - **Persistence.** A mutation is applied locally and *then* written back, coalesced on a debounce.
 *   A splitter drag emits a layout per frame; none of them may become a write, and the last one must
 *   survive the tab being closed — hence `flushLayout` (layout/persistence.ts) and the listeners on the way out.
 * - **Failure.** The same `reportFailure()` toast-and-log as the container store.
 *
 * **A layout is written back to this browser, and to the server only when asked.** An unpinned
 * workspace is where this window is pointing and never leaves the browser at all; a *saved* one is a
 * document the account owns, and its arrangement goes to the server when somebody chooses "Save
 * workspace" and at no other time ({@link saveWorkspace}). In between, what has been opened and split
 * is kept in local storage as a **draft** (`lib/local-view-groups.ts`), so a reload finds the window
 * as it was left without the tabs you opened on a laptop rearranging the desktop you left running.
 *
 * Everything else about a workspace — its name, its icon, its folder, its order, whether it is open —
 * is metadata rather than arrangement, and still goes to the server as it changes.
 *
 * The store is split by concern under `state/layout/`: the groups and what is read off them
 * (`store.ts`), how they are written back (`persistence.ts`), the workspace lifecycle
 * (`view-groups.ts`) and folders and rail order (`folders.ts`). This module is the entry point: the
 * tabs and panes of the workspace in front, and everything the store exports.
 */

export {
    activeContainerId,
    activeGroup,
    activeGroupId,
    activeLayout,
    activePaneId,
    activeTabId,
    draggingTabId,
    isEmptyWorkspace,
    layoutReady,
    openGroups,
    savedGroups,
    viewGroups
} from "@/state/layout/store";
export {
    activateViewGroup,
    closeAllViewGroups,
    closeOtherViewGroups,
    closeViewGroup,
    deleteViewGroup,
    ensureViewGroupsLoaded,
    newWorkspacePage,
    saveWorkspace,
    updateViewGroupAppearance
} from "@/state/layout/view-groups";
export { foldTogether, moveViewGroup, renameViewGroupFolder, setViewGroupFolder } from "@/state/layout/folders";

// --- tabs and panes ---------------------------------------------------------------------------------

/**
 * Opens a container in the active group. A container that is already open somewhere is revealed
 * there rather than opened a second time, unless the caller names a pane.
 *
 * **A phone has no preview tabs.** Everything opened there is kept: with no strip to see a tab in
 * italics, a tab that silently took the place of the one before read as that tab having vanished.
 */
export function openInLayout(
    containerId: string,
    requested: { preview?: boolean; paneId?: string; index?: number; replace?: string } = {}
): void {
    const options = compact.value ? { ...requested, preview: false } : requested;
    if (!activeGroup.value) {
        // Either the shell has not finished loading — a deep link, or a sidebar click on a fast
        // connection — or there is no workspace at all, which is the new-workspace page. Both are
        // answered by the same wait, and the second one by creating the workspace this is about to
        // land in.
        void ensureActive().then(() => {
            if (activeGroup.value) {
                openInLayout(containerId, options);
            }
        });
        return;
    }
    mutate(activeId.value, (layout) => {
        // The pane of the tab being replaced, when there is one: that tab is where the reader is
        // looking, and taking its place from another pane would be opening somewhere else entirely.
        const holding = options.replace ? tree.findTab(layout, options.replace)?.pane.id : undefined;
        const paneId = options.paneId ?? holding ?? tree.paneShowing(layout, containerId)?.id;
        return tree.openTab(layout, containerId, { ...options, ...(paneId !== undefined && { paneId }) }).layout;
    });
}

/**
 * Back, in a tab: the newest step the view inside it offered (`state/tab-history.ts`). Returns whether
 * there was anywhere to go.
 */
export function goBack(tabId: string | undefined = activeTabId.value): boolean {
    const step = tabId ? popViewStep(tabId) : undefined;
    step?.go();
    return step !== undefined;
}

/**
 * Opens a tab with nothing behind it yet — the start page, or the agent — and returns the tab it is
 * in, so that whoever asked for it can put a search term or a question in the box it just made.
 *
 * Async only because of the case the sidebar's click has too: something can ask for a tab before the
 * shell has finished loading its groups, and dropping the request would be worse than waiting for it.
 */
export async function openBlankTab(
    kind: tree.BlankKind,
    options: { paneId?: string } = {}
): Promise<string | undefined> {
    if (!activeGroup.value) {
        await ensureActive();
    }
    if (!activeGroup.value) {
        return undefined;
    }
    let opened: string | undefined;
    mutate(activeId.value, (layout) => {
        const result = tree.openBlankTab(layout, kind, options);
        opened = result.tabId;
        return result.layout;
    });
    return opened;
}

/**
 * The same, in a **new column of its own** at the right-hand edge of the layout — the agent's own
 * pane (§8.1). Whether there is room for one is the caller's decision, because only the caller knows
 * how wide the thing it is opening has to be; `share` is how much of the window it takes.
 */
export async function openBlankTabAside(
    kind: tree.BlankKind,
    options: { share?: number } = {}
): Promise<string | undefined> {
    if (!activeGroup.value) {
        await ensureActive();
    }
    if (!activeGroup.value) {
        return undefined;
    }
    const tabId = tree.nextTabId();
    mutate(activeId.value, (layout) => {
        const tab = { id: tabId, containerId: null, kind, preview: false };
        // Focused, so the caret lands in what was just opened — a conversation you have to click into
        // is not one you were given. What that used to cost is gone: `openTab` no longer treats the
        // agent's pane as "here", so the next document still opens in the pane you were reading.
        return tree.splitRoot(layout, "right", tab, { ...options, focus: true }).layout;
    });
    return tabId;
}

/** Points a tab at a container, or empties it again. The agent's tab, in both directions (§8.1). */
export function setTabContainer(tabId: string, containerId: string | null): void {
    mutate(activeId.value, (layout) => tree.setTabContainer(layout, tabId, containerId));
}

/**
 * The tab holding a plugin's own view in the active group, if it has one open (ADR 0052).
 *
 * `visible` is the difference between open and on screen: a tab behind another is neither hidden nor
 * shown, and a plugin's floating button reads it to decide whether it would be leading somewhere the
 * person already is.
 */
export function tabOfKind(
    kind: string
): ComputedRef<{ paneId: string; tabId: string; containerId: string | null; visible: boolean } | undefined> {
    return computed(() => {
        const layout = activeLayout.value;
        const found = layout ? tree.findTabOfKind(layout, kind) : undefined;
        return found
            ? {
                  paneId: found.pane.id,
                  tabId: found.tab.id,
                  containerId: found.tab.containerId,
                  visible: found.pane.activeTabId === found.tab.id
              }
            : undefined;
    });
}

/**
 * Every container the active group has open, in layout order and without repeats.
 *
 * "What am I looking at", which is what the agent is shown before every turn (§8.1) and what any
 * plugin asking the same question gets through `ctx.ui.openContainers`. Computed on demand rather
 * than held: tabs open and close between one question and the next, and the answer is only ever
 * wanted at the moment it is asked.
 */
export function openContainerIds(): string[] {
    const layout = activeLayout.value;
    if (!layout) {
        return [];
    }
    const ids = tree
        .leaves(layout)
        .flatMap((pane) => pane.tabs.map((tab) => tab.containerId))
        .filter((id): id is string => id !== null);
    return [...new Set(ids)];
}

/** Tab id → what the view in that tab says it is presenting inside itself (`ctx.ui.showing`). */
const presentedInTabs = reactive(new Map<string, readonly string[]>());

/**
 * Records what the view in a tab says it is showing inside itself (`ctx.ui.showing`); an empty list
 * forgets the tab. Feeds {@link onScreenContainerIds}.
 */
export function presentInTab(tabId: string, containerIds: readonly string[]): void {
    if (containerIds.length === 0) {
        presentedInTabs.delete(tabId);
    } else {
        presentedInTabs.set(tabId, [...containerIds]);
    }
}

/**
 * What is **on screen** in the active workspace: the tab in front in every pane, and whatever the view
 * in that tab says it is presenting — the room inside a chat client. Unlike {@link openContainerIds},
 * a tab behind another in its pane does not count, because this answers "is the person looking at it".
 */
export const onScreenContainerIds: ComputedRef<ReadonlySet<string>> = computed(() => {
    const ids = new Set<string>();
    const layout = activeLayout.value;
    if (!layout) {
        return ids;
    }
    for (const pane of tree.leaves(layout)) {
        const tab = pane.tabs.find((candidate) => candidate.id === pane.activeTabId);
        if (!tab) {
            continue;
        }
        if (tab.containerId) {
            ids.add(tab.containerId);
        }
        for (const id of presentedInTabs.get(tab.id) ?? []) {
            ids.add(id);
        }
    }
    return ids;
});

/** Closes one tab of the active workspace; closing its last tab closes the workspace (§6.1). */
export function closeTab(paneId: string, tabId: string): void {
    mutate(activeId.value, (layout) => tree.closeTab(layout, paneId, tabId));
}

/**
 * The tab strip's menu: every tab in `paneId` but one, or every tab in it when there is none to keep.
 *
 * A pane rather than the whole workspace, because the menu is opened on a tab and a tab belongs to a
 * strip. Closing every tab of the *only* pane empties the workspace, which closes it — the §6.1 rule
 * `mutate` owns, and the same thing that happens when the last tab is closed one at a time.
 */
export function closeOtherTabs(paneId: string, keepTabId: string): void {
    closeTabsExcept(paneId, keepTabId);
}

/** Every tab in `paneId` — the tab strip menu's "Close all". See {@link closeOtherTabs}. */
export function closeAllTabs(paneId: string): void {
    closeTabsExcept(paneId, undefined);
}

/**
 * Every tab in the workspace, in every pane, as one change — the phone's "Close all tabs", where the
 * panes are not drawn and the tab list is one list. Emptying the workspace closes it, as closing its
 * last tab one at a time does (§6.1).
 */
export function closeEveryTab(): void {
    mutate(activeId.value, (current) =>
        tree.leaves(current).reduce(
            (layout, pane) =>
                tree.closeTabs(
                    layout,
                    pane.id,
                    pane.tabs.map((tab) => tab.id)
                ),
            current
        )
    );
}

function closeTabsExcept(paneId: string, keepTabId: string | undefined): void {
    const layout = activeLayout.value;
    const pane = layout ? tree.paneById(layout, paneId) : undefined;
    if (!pane) {
        return;
    }
    const doomed = pane.tabs.map((tab) => tab.id).filter((id) => id !== keepTabId);
    mutate(activeId.value, (current) => tree.closeTabs(current, paneId, doomed));
}

/** Puts a tab in front within its pane in the active workspace. */
export function activateTab(paneId: string, tabId: string): void {
    mutate(activeId.value, (layout) => tree.activateTab(layout, paneId, tabId));
}

/** Turns a preview tab permanent in the active workspace. See {@link tree.promoteTab}. */
export function promoteTab(tabId: string): void {
    mutate(activeId.value, (layout) => tree.promoteTab(layout, tabId));
}

/** Reorders or moves a tab in the active workspace. See {@link tree.moveTab} for what `index` counts. */
export function moveTab(tabId: string, toPaneId: string, index: number): void {
    mutate(activeId.value, (layout) => tree.moveTab(layout, tabId, toPaneId, index));
}

/**
 * Splits a pane and opens a container in the new half. The container-shaped sibling of
 * {@link splitWithTab}: what a sidebar row dropped on a pane's edge does, where there is no tab yet.
 *
 * A container already open elsewhere is opened *again* rather than moved, because that is what
 * dropping it beside itself asks for — two panes on the same document is a legitimate thing to want,
 * and the CRDT makes the two views the same document rather than two copies of it.
 */
export function openInSplit(paneId: string, direction: tree.SplitDirection, containerId: string): void {
    mutate(activeId.value, (layout) => {
        const tab = { id: tree.nextTabId(), containerId, kind: "start" as const, preview: false };
        return tree.splitPane(layout, paneId, direction, tab).layout;
    });
}

/**
 * Splits `paneId` and moves an existing tab into the new half — a tab dropped on a pane's edge. The
 * counterpart of {@link openInSplit} for a tab rather than a container.
 */
export function splitWithTab(paneId: string, direction: tree.SplitDirection, tabId: string): void {
    mutate(activeId.value, (layout) => {
        const found = tree.findTab(layout, tabId);
        return found ? tree.splitPane(layout, paneId, direction, found.tab).layout : layout;
    });
}

/** Makes `paneId` the focused pane of the active workspace. See {@link tree.focusPane}. */
export function focusPane(paneId: string): void {
    mutate(activeId.value, (layout) => tree.focusPane(layout, paneId));
}

/** Stores the sizes a splitter drag produced for the children of `parentId`. See {@link tree.setSizes}. */
export function setSizes(parentId: string, sizes: number[]): void {
    mutate(activeId.value, (layout) => tree.setSizes(layout, parentId, sizes));
}

/** The keybinding layer's entry point: close whatever the focused pane is showing. */
export function closeActiveTab(): void {
    const layout = activeLayout.value;
    const pane = layout ? tree.activePane(layout) : undefined;
    if (pane?.activeTabId) {
        closeTab(pane.id, pane.activeTabId);
    }
}

/**
 * Applies one tree operation to a group and schedules the write-back.
 *
 * The §6.1 rule lives here rather than in any single operation, because *any* of them can be the one
 * that empties a group — closing the last tab, dragging it into another group's pane later, or a
 * container being deleted underneath it.
 *
 * **Always**, including the last one open. There are no empty workspaces: a workspace is a set of
 * things you have open, so one with nothing in it is not a workspace with no tabs, it is nothing. What
 * used to stand in that state's place — a tile that had to exist so the shell had somewhere to be — is
 * now the rail's `+`, which is selectable and shows the start page (§6.1).
 */
function mutate(groupId: string | undefined, apply: (layout: Layout) => Layout): void {
    const group = groupId ? groupsById.get(groupId) : undefined;
    if (!group) {
        return;
    }
    const next = apply(group.layout);
    if (next === group.layout) {
        return;
    }
    const emptied = tree.tabCount(group.layout) > 0 && tree.tabCount(next) === 0;
    groupsById.set(group.id, { ...group, layout: next });
    forgetClosedTabs();
    if (emptied) {
        // A workspace closes when its last tab does. Saving the empty arrangement first would be a
        // write for a workspace that is about to stop existing — and for a saved one it would replace
        // the layout somebody kept with the empty one they have just walked out of.
        void closeViewGroup(group.id);
        return;
    }
    schedule(group.id);
}

/**
 * A container that no longer exists — deleted, or no longer readable by this user — cannot stay on
 * screen, and its tab is meaningless in every group, not just the visible one.
 */
shellEvents.on("container.deleted", ({ containerId }) => {
    for (const group of [...groupsById.values()]) {
        const doomed = group.layout.nodes.flatMap((node) =>
            node.tabs
                .filter((tab) => tab.containerId === containerId)
                .map((tab) => ({ paneId: node.id, tabId: tab.id }))
        );
        if (doomed.length > 0) {
            mutate(group.id, (layout) =>
                doomed.reduce((current, { paneId, tabId }) => tree.closeTab(current, paneId, tabId), layout)
            );
        }
    }
});
