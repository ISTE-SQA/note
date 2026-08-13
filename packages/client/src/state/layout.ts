import { ApiRequestError } from "@/lib/api";
import { isLocalGroupId, newLocalGroupId, readLocalGroups, writeLocalGroups } from "@/lib/local-view-groups";
import { logger } from "@/lib/logger";
import { shellEvents } from "@/lib/shell-events";
// A namespace import, unusually for this codebase: the store's own exports are `closeTab`,
// `moveTab`, `setSizes` and friends — the same names the pure module uses — and aliasing eight of
// them one by one reads far worse than `tree.` at the call site.
import * as tree from "@/lib/layout-tree";
import { api, currentUser } from "@/state/auth";
import { retainViews, paneViewKey, tabViewKey } from "@/state/view-state";
import { appendAfter, between, compareSiblings } from "@note/container-model";
import { emptyLayout, validateLayout, type Layout, type ViewGroup, type ViewGroupUpdateRequest } from "@note/protocol";
import { computed, reactive, ref, type ComputedRef } from "vue";
import { toast } from "vue-sonner";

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
 *   A splitter drag emits a layout per frame; none of them may become a request, and the last one
 *   must survive the tab being closed — hence {@link flushLayout} and the `keepalive` listeners.
 * - **Failure.** The same `report()` toast-and-log as the container store.
 *
 * **Where a group is written back to depends on whether it is pinned.** A pinned group is a saved
 * layout and goes to the server, so it is the same on every machine; an unpinned one is only where
 * this window is pointing and stays in this browser's local storage (`lib/local-view-groups.ts`).
 * Everything below is written so that this is a question about *transport* and nothing else — one
 * `save()`, one debounce, one `groupsById`, two destinations.
 */

/** How long a burst of mutations is allowed to coalesce before it is written back. */
const saveDelay = 600;

const groupsById = reactive(new Map<string, ViewGroup>());
const activeId = ref<string | undefined>(undefined);

export const viewGroups: ComputedRef<ViewGroup[]> = computed(() => [...groupsById.values()].sort(compareSiblings));
export const openGroups: ComputedRef<ViewGroup[]> = computed(() => viewGroups.value.filter((group) => group.open));
export const savedGroups: ComputedRef<ViewGroup[]> = computed(() => viewGroups.value.filter((group) => group.pinned));

export const activeGroupId = activeId;
export const activeGroup: ComputedRef<ViewGroup | undefined> = computed(() =>
    activeId.value ? groupsById.get(activeId.value) : undefined
);
export const activeLayout: ComputedRef<Layout | undefined> = computed(() => activeGroup.value?.layout);

/** The pane an "open here" without a pane id lands in, and the one the tab strip draws as focused. */
export const activePaneId: ComputedRef<string | undefined> = computed(() => {
    const layout = activeLayout.value;
    return layout ? tree.activePane(layout)?.id : undefined;
});

/**
 * The container the focused pane is showing — the answer to "where am I?" for anything outside the
 * panes that wants to keep up with them, which so far is the sidebar following along (§6.2).
 *
 * `undefined` for a blank tab, the start page and the agent's own tab: those are places in the shell,
 * not places in the tree, and a follower should stay where it is rather than clear itself.
 */
export const activeContainerId: ComputedRef<string | undefined> = computed(() => {
    const layout = activeLayout.value;
    const pane = layout ? tree.activePane(layout) : undefined;
    const tab = pane?.tabs.find((candidate) => candidate.id === pane.activeTabId);
    return tab?.containerId ?? undefined;
});

/** False until the first listing has resolved — the shell shows a skeleton rather than an empty state. */
export const layoutReady = ref(false);

/**
 * The tab currently being dragged, and the flavour it rides in. Both are ephemeral shell state
 * rather than part of the document, and both are shared between the tab strip that started the drag
 * and the pane body that may end it, exactly as `components/sidebar/state.ts` does for rows.
 *
 * The ref exists *as well as* the MIME type because `dataTransfer.getData` returns nothing during
 * `dragover` — the flavour is all a drop target can see there, and the payload has to come from here.
 */
export const layoutTabDragType = "application/x-note-layout-tab";
export const draggingTabId = ref<string | undefined>(undefined);

// --- loading ----------------------------------------------------------------------------------------

let loading: Promise<void> | undefined;

/**
 * Fetches the user's view groups once, whoever asks first. Concurrent callers share the promise —
 * the shell, the side rail and the first `openInLayout` all want this and none of them coordinate.
 */
export function ensureViewGroupsLoaded(): Promise<void> {
    loading ??= load();
    return loading;
}

async function load(): Promise<void> {
    // This browser's own groups first, and without awaiting anything: they are already here, and the
    // shell should not wait on a round trip to show the window the user closed it as.
    for (const group of readLocalGroups(localOwner())) {
        adopt(group);
    }
    try {
        for (const group of await api.listViewGroups()) {
            adopt(group);
        }
    } catch (error) {
        // Cleared so that a later caller retries: a shell with no saved layouts in it is not a state
        // to be stuck in. The local groups are already adopted, so the window still opens on what it
        // was showing — which is most of what the user wanted from this call anyway.
        loading = undefined;
        report("Could not load your saved workspaces", error);
    }

    const restored = mostRecent(openGroups.value);
    if (restored) {
        activeId.value = restored.id;
    } else if (viewGroups.value.length === 0) {
        await createViewGroup();
    } else {
        // Everything this user has is a closed saved layout; reopen the one they used last.
        await activateViewGroup(mostRecent(viewGroups.value)!.id);
    }
    layoutReady.value = true;
}

function mostRecent(groups: readonly ViewGroup[]): ViewGroup | undefined {
    return [...groups].sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt))[0];
}

// --- view groups ------------------------------------------------------------------------------------

/**
 * Opens a new view group.
 *
 * The layout it starts with is **empty** — one pane, no tabs — and that is what the start page is for:
 * a group with nothing in it is the question "what now?", and a tab strip carrying a single "New tab"
 * above the page that answers it is a bar announcing that nothing is open. The first thing opened
 * from the page, or the agent, is what makes the first tab (§6.3).
 */
export async function createViewGroup(
    options: { name?: string; pinned?: boolean; activate?: boolean } = {}
): Promise<ViewGroup | undefined> {
    const layout = emptyLayout(tree.nextNodeId());
    // Unpinned, which is every group the rail's "+" makes, is this browser's business alone. Nothing
    // is sent, so there is nothing to fail and no round trip before the group is on screen.
    if (options.pinned !== true) {
        const now = new Date().toISOString();
        const created: ViewGroup = {
            id: newLocalGroupId(),
            name: options.name ?? "Workspace",
            icon: null,
            pinned: false,
            open: true,
            sortKey: appendAfter(viewGroups.value.at(-1)?.sortKey ?? null),
            folder: null,
            layout,
            lastActiveAt: now,
            createdAt: now,
            updatedAt: now
        };
        groupsById.set(created.id, created);
        if (options.activate !== false) {
            activeId.value = created.id;
        }
        persistLocal();
        return created;
    }

    try {
        const created = await api.createViewGroup({
            name: options.name ?? "Workspace",
            pinned: true,
            // Sent rather than left to the server so that the pane id is one this session generated
            // and can be handed straight back to the tree functions.
            layout
        });
        adopt(created);
        if (options.activate !== false) {
            // Set locally, not through `activateViewGroup`: creating a group already stamps
            // `lastActiveAt` server-side, and a PATCH one millisecond after the POST says nothing.
            activeId.value = created.id;
        }
        return created;
    } catch (error) {
        report("Could not create a workspace", error);
        return undefined;
    }
}

export async function activateViewGroup(id: string): Promise<void> {
    const group = groupsById.get(id);
    if (!group) {
        return;
    }
    activeId.value = id;
    if (group.open && sameSecond(group.lastActiveAt)) {
        // Switching back and forth between two groups must not be a PATCH per click.
        return;
    }
    groupsById.set(id, { ...group, open: true, lastActiveAt: new Date().toISOString() });
    if (isLocalGroupId(id)) {
        persistLocal();
        return;
    }
    const patch: ViewGroupUpdateRequest = group.open ? { active: true } : { open: true, active: true };
    try {
        adopt(await api.updateViewGroup(id, patch));
    } catch (error) {
        report("Could not switch to that workspace", error);
    }
}

function sameSecond(timestamp: string): boolean {
    return Date.now() - Date.parse(timestamp) < 1000;
}

/**
 * Closes a group the way §6.1 asks: a pinned one is a *saved* layout and survives with its tabs
 * intact, an unpinned one is gone for good. Either way the shell always has a group to show, so the
 * last one closing immediately produces a fresh one.
 */
export async function closeViewGroup(id: string): Promise<void> {
    const group = groupsById.get(id);
    if (!group) {
        return;
    }
    // A saved layout closing with a debounced write still pending has to take that write with it —
    // it is about to stop being rendered, so nothing else will ever schedule it again.
    const unsaved = group.pinned && dirty.has(id) && validateLayout(group.layout) === undefined;
    cancelSave(id);
    if (group.pinned) {
        groupsById.set(id, { ...group, open: false });
    } else {
        groupsById.delete(id);
        forgetClosedTabs();
    }
    if (activeId.value === id) {
        activeId.value = undefined;
        await succeed(id);
    }
    if (isLocalGroupId(id)) {
        persistLocal();
        return;
    }
    try {
        if (group.pinned) {
            adopt(await api.updateViewGroup(id, { open: false, ...(unsaved && { layout: group.layout }) }));
        } else {
            await api.deleteViewGroup(id);
        }
    } catch (error) {
        report("Could not close that workspace", error);
    }
}

export async function deleteViewGroup(id: string): Promise<void> {
    if (!groupsById.has(id)) {
        return;
    }
    cancelSave(id);
    groupsById.delete(id);
    forgetClosedTabs();
    if (activeId.value === id) {
        activeId.value = undefined;
        await succeed(id);
    }
    if (isLocalGroupId(id)) {
        persistLocal();
        await dissolveThinFolders();
        return;
    }
    try {
        await api.deleteViewGroup(id);
    } catch (error) {
        report("Could not delete that workspace", error);
    }
    // Deleting one of two members leaves a box around the other one.
    await dissolveThinFolders();
}

/** Picks what to show once `closed` is gone: the most recently used open group, or a new one. */
async function succeed(closed: string): Promise<void> {
    const next = mostRecent(openGroups.value.filter((group) => group.id !== closed));
    if (next) {
        await activateViewGroup(next.id);
    } else {
        await createViewGroup();
    }
}

/**
 * Pinning is the one direction a group crosses the wire in: it stops being where this window is
 * pointing and becomes a saved layout, which is a thing the account owns rather than the browser.
 *
 * For a local group that means a POST rather than a PATCH, and the id changes — the server issues its
 * own, and a `local-…` one is by construction not a row. Everything holding the old id has to be told,
 * which is exactly the active group and nothing else, because a group id does not appear in any
 * layout.
 */
export async function saveViewGroupAsPinned(id: string): Promise<void> {
    const group = groupsById.get(id);
    if (!group) {
        return;
    }
    if (!isLocalGroupId(id)) {
        await patchGroup(
            id,
            { pinned: true },
            (current) => ({ ...current, pinned: true }),
            "Could not save that layout"
        );
        return;
    }
    cancelSave(id);
    try {
        const created = await api.createViewGroup({
            name: group.name,
            icon: group.icon,
            pinned: true,
            layout: group.layout
        });
        groupsById.delete(id);
        adopt(created);
        if (activeId.value === id) {
            activeId.value = created.id;
        }
        persistLocal();
    } catch (error) {
        report("Could not save that workspace", error);
    }
}

/**
 * Un-saving a layout: it stays on the server as an ordinary open group rather than being deleted, so
 * dragging a tile out of the saved section is not a way to lose a layout by accident. Pinning goes the
 * other way through {@link saveViewGroupAsPinned}, which has to *create* the row for a local group.
 */
export async function setViewGroupPinned(id: string, pinned: boolean): Promise<void> {
    if (pinned) {
        await saveViewGroupAsPinned(id);
        return;
    }
    await patchGroup(id, { pinned: false }, (group) => ({ ...group, pinned: false }), "Could not unpin that workspace");
}

export async function renameViewGroup(id: string, name: string): Promise<void> {
    await patchGroup(id, { name }, (group) => ({ ...group, name }), "Could not rename that workspace");
}

export async function setViewGroupIcon(id: string, icon: string | null): Promise<void> {
    await patchGroup(id, { icon }, (group) => ({ ...group, icon }), "Could not change that icon");
}

// --- folders ----------------------------------------------------------------------------------------

/**
 * Files a group under a folder, or takes it out of one.
 *
 * A folder is its name and nothing else (see the DTO): these two calls are the whole of the model, and
 * a folder that loses its last member stops existing because nothing is left carrying the name.
 */
export async function setViewGroupFolder(id: string, folder: string | null): Promise<void> {
    await fileUnder(id, folder);
    await dissolveThinFolders();
}

/** The write on its own, without the tidying up — for the callers that do several of these at once. */
async function fileUnder(id: string, folder: string | null): Promise<void> {
    await patchGroup(id, { folder }, (group) => ({ ...group, folder }), "Could not move that workspace");
}

/**
 * A folder that is down to one member stops being a folder, and its last member becomes a tile again.
 *
 * A folder exists to say "these belong together", and one thing cannot belong with itself: a box drawn
 * around a single workspace costs a click to reach what it holds and says nothing in exchange. The
 * state is reachable by ordinary use — drag the second of two out, delete it, and the box stays behind
 * with the survivor hidden inside it — so it is undone rather than defended against.
 *
 * It writes through `fileUnder` rather than through the exported call, which is what keeps this from
 * calling itself.
 */
async function dissolveThinFolders(): Promise<void> {
    const members = new Map<string, ViewGroup[]>();
    for (const group of viewGroups.value) {
        if (group.folder) {
            const filed = members.get(group.folder) ?? [];
            filed.push(group);
            members.set(group.folder, filed);
        }
    }
    const alone = [...members.values()].filter((filed) => filed.length === 1).map((filed) => filed[0]!);
    await Promise.all(alone.map((group) => fileUnder(group.id, null)));
}

/**
 * Renames a folder, which means renaming it on every group filed under it.
 *
 * All of them first, and the tidying up once at the end: a rename applied one member at a time passes
 * through a moment where half the members carry the old name and half the new, and pruning in that
 * moment would read a two-member folder as two folders of one and dissolve the pair.
 */
export async function renameViewGroupFolder(from: string, to: string): Promise<void> {
    const name = to.trim();
    const members = viewGroups.value.filter((group) => group.folder === from);
    await Promise.all(members.map((group) => fileUnder(group.id, name || null)));
    await dissolveThinFolders();
}

/**
 * A name nothing else is using, for a folder that is being made right now.
 *
 * "Folder", then "Folder 2", and so on: the names are what identifies a folder, so two folders called
 * the same thing would silently be one folder — which is the single way this model can go wrong, and
 * the only place that has to care about it.
 */
export function freshFolderName(base = "Folder"): string {
    const taken = new Set(viewGroups.value.map((group) => group.folder).filter(Boolean));
    if (!taken.has(base)) {
        return base;
    }
    for (let index = 2; index < 500; index += 1) {
        const candidate = `${base} ${index}`;
        if (!taken.has(candidate)) {
            return candidate;
        }
    }
    return `${base} ${crypto.randomUUID().slice(0, 4)}`;
}

/**
 * Moves a group in the rail: after `afterId`, or to the front when that is null.
 *
 * The rail's order is a fractional index like every other order in this product, so a move is one new
 * key rather than a renumbering — and the same call works for a group that lives on the server and one
 * that lives in this browser, because only the transport differs.
 */
export async function moveViewGroup(id: string, afterId: string | null, folder?: string | null): Promise<void> {
    await place(id, afterId, folder);
    // Dragging the second-to-last tile out of a box is this call, so the box it left is checked here
    // as well as in `setViewGroupFolder`.
    await dissolveThinFolders();
}

/**
 * Puts two workspaces in a folder together — the gesture from a phone's home screen, and the one
 * operation here that is **two writes with an invariant between them**.
 *
 * It has to be one call for that reason. Filing the target and then moving the dragged one under the
 * same name passes through a moment where exactly one workspace carries it, and a moment is all
 * `dissolveThinFolders` needs to decide there is no folder there and take the name off again: the box
 * appeared and vanished within the drop, which is a folder that "does not work" and no error anywhere.
 * So the writes happen through {@link place}, which does not tidy up, and the tidying happens once at
 * the end when both members are in.
 */
export async function foldTogether(id: string, withId: string, name?: string): Promise<void> {
    const dragged = groupsById.get(id);
    const target = groupsById.get(withId);
    if (!dragged || !target || id === withId) {
        return;
    }
    // The name *is* the folder's identity, so joining the one the target is already in beats making a
    // second box of the same two workspaces.
    const folder = target.folder ?? name ?? freshFolderName();
    if (!target.folder) {
        await fileUnder(target.id, folder);
    }
    await place(id, withId, folder);
    await dissolveThinFolders();
}

/** The move itself, with no tidying up after it: for the callers that make more than one write. */
async function place(id: string, afterId: string | null, folder?: string | null): Promise<void> {
    const group = groupsById.get(id);
    if (!group) {
        return;
    }
    /*
     * "Put it after itself" is what letting go of a drag that went nowhere looks like.
     *
     * A tile dropped on the run below the last one lands after the last one, and when the tile *is*
     * the last one that is itself; the same happens either side of the tile it was picked up from. The
     * order does not change in any of those, but the server refuses the request outright, so a gesture
     * whose whole meaning was "never mind" answered with an error toast. It is not a move; it is
     * nothing, and nothing is what it now does.
     */
    if (afterId === id) {
        if (folder !== undefined && folder !== group.folder) {
            await fileUnder(id, folder);
        }
        return;
    }
    const ordered = viewGroups.value.filter((other) => other.id !== id);
    const index = afterId ? ordered.findIndex((other) => other.id === afterId) : -1;
    const before = index >= 0 ? (ordered[index]?.sortKey ?? null) : null;
    const after = ordered[index + 1]?.sortKey ?? null;
    const sortKey = between(before, after);
    const moved: ViewGroup = { ...group, sortKey, ...(folder !== undefined ? { folder } : {}) };
    groupsById.set(id, moved);

    if (isLocalGroupId(id)) {
        persistLocal();
        return;
    }
    try {
        await api.reorderViewGroup(id, afterId);
        if (folder !== undefined) {
            adopt(await api.updateViewGroup(id, { folder }));
        }
    } catch (error) {
        groupsById.set(id, group);
        report("Could not move that workspace", error);
    }
}

/** Optimistic, with a rollback: none of these can fail structurally, and the rail must not lag. */
async function patchGroup(
    id: string,
    patch: ViewGroupUpdateRequest,
    apply: (group: ViewGroup) => ViewGroup,
    message: string
): Promise<void> {
    const group = groupsById.get(id);
    if (!group) {
        return;
    }
    groupsById.set(id, apply(group));
    if (isLocalGroupId(id)) {
        persistLocal();
        return;
    }
    try {
        adopt(await api.updateViewGroup(id, patch));
    } catch (error) {
        groupsById.set(id, group);
        report(message, error);
    }
}

// --- tabs and panes ---------------------------------------------------------------------------------

/**
 * Opens a container in the active group. A container that is already open somewhere is revealed
 * there rather than opened a second time, unless the caller names a pane.
 */
export function openInLayout(
    containerId: string,
    options: { preview?: boolean; paneId?: string; index?: number } = {}
): void {
    if (!activeGroup.value) {
        // Something asked to open a container before the shell finished loading — a deep link, or a
        // sidebar click on a fast connection. Wait for the groups rather than dropping it.
        void ensureViewGroupsLoaded().then(() => {
            if (activeGroup.value) {
                openInLayout(containerId, options);
            }
        });
        return;
    }
    mutate(activeId.value, (layout) => {
        const paneId = options.paneId ?? tree.paneShowing(layout, containerId)?.id;
        return tree.openTab(layout, containerId, { ...options, ...(paneId !== undefined && { paneId }) }).layout;
    });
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
        await ensureViewGroupsLoaded();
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
        await ensureViewGroupsLoaded();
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

/** The agent's tab in the active group, if it has one open. */
export const agentTab: ComputedRef<{ paneId: string; tabId: string; containerId: string | null } | undefined> =
    computed(() => {
        const layout = activeLayout.value;
        const found = layout ? tree.findAgentTab(layout) : undefined;
        return found ? { paneId: found.pane.id, tabId: found.tab.id, containerId: found.tab.containerId } : undefined;
    });

/**
 * Whether the agent is actually on screen — its tab exists *and* is the one its pane is showing.
 *
 * The shell hides the floating button while this is true. The button is a door, and a door drawn on
 * top of the room it opens is in the way: it floats over the bottom right corner of the pane area,
 * which once the agent has a column of its own is the agent's own composer.
 */
export const agentVisible: ComputedRef<boolean> = computed(() => {
    const layout = activeLayout.value;
    const found = layout ? tree.findAgentTab(layout) : undefined;
    return found !== undefined && found.pane.activeTabId === found.tab.id;
});

export function closeTab(paneId: string, tabId: string): void {
    mutate(activeId.value, (layout) => tree.closeTab(layout, paneId, tabId));
}

export function activateTab(paneId: string, tabId: string): void {
    mutate(activeId.value, (layout) => tree.activateTab(layout, paneId, tabId));
}

export function promoteTab(tabId: string): void {
    mutate(activeId.value, (layout) => tree.promoteTab(layout, tabId));
}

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

export function splitWithTab(paneId: string, direction: tree.SplitDirection, tabId: string): void {
    mutate(activeId.value, (layout) => {
        const found = tree.findTab(layout, tabId);
        return found ? tree.splitPane(layout, paneId, direction, found.tab).layout : layout;
    });
}

export function focusPane(paneId: string): void {
    mutate(activeId.value, (layout) => tree.focusPane(layout, paneId));
}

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
 * **Unless it is the only one left.** A group closing produces a successor, and when there is no other
 * open group the successor is a brand new group in the same place, showing the same start page: the
 * whole event is a flicker, a rail tile replaced by an identical rail tile, and whatever the user had
 * pinned to that window — its name, its icon — is thrown away for nothing. An empty group is a
 * perfectly good state now that it is the start page rather than a bar with no tabs in it.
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
    const elsewhere = openGroups.value.some((candidate) => candidate.id !== group.id);
    if (emptied && !group.pinned && elsewhere) {
        // A view group closes when its last tab does. Saving the empty layout first would be a
        // request for a row that is about to be deleted.
        void closeViewGroup(group.id);
        return;
    }
    schedule(group.id);
}

/**
 * Releases the view state (`state/view-state.ts`) of every tab that is no longer open anywhere.
 *
 * Here rather than in `closeTab`, because closing a tab is not the only way to lose one: a group is
 * deleted, a container is removed underneath its tabs, a whole layout is replaced by one from the
 * server. Recomputing the live set after any mutation is a walk over a handful of arrays and is the
 * one version of this that cannot be forgotten at a new call site.
 */
function forgetClosedTabs(): void {
    const live = new Set<string>();
    for (const group of groupsById.values()) {
        for (const node of group.layout.nodes) {
            live.add(paneViewKey(node.id));
            for (const tab of node.tabs) {
                live.add(tabViewKey(tab.id));
            }
        }
    }
    retainViews(live);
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

// --- persistence ------------------------------------------------------------------------------------

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const dirty = new Set<string>();
/** Per group, so that two write-backs of the same layout can never land out of order. */
const inFlight = new Map<string, Promise<void>>();

function schedule(id: string): void {
    dirty.add(id);
    const pending = timers.get(id);
    if (pending !== undefined) {
        clearTimeout(pending);
    }
    timers.set(
        id,
        setTimeout(() => {
            timers.delete(id);
            void save(id);
        }, saveDelay)
    );
}

function cancelSave(id: string): void {
    const pending = timers.get(id);
    if (pending !== undefined) {
        clearTimeout(pending);
        timers.delete(id);
    }
    dirty.delete(id);
}

function save(id: string, options: { keepalive?: boolean } = {}): Promise<void> {
    if (!dirty.delete(id)) {
        return inFlight.get(id) ?? Promise.resolve();
    }
    const group = groupsById.get(id);
    if (!group) {
        return Promise.resolve();
    }
    const layout = group.layout;
    const problem = validateLayout(layout);
    if (problem) {
        // A bug in the layout engine. Reporting it here — where the tree that caused it is still in
        // memory — is worth much more than the 400 the server would answer with in half a second.
        logger.error("refusing to save a layout that is not a tree", problem, layout);
        return Promise.resolve();
    }
    if (isLocalGroupId(id)) {
        // Synchronous, so `keepalive` means nothing here: there is no request to outlive the page.
        persistLocal();
        return Promise.resolve();
    }

    const run = async (): Promise<void> => {
        try {
            adopt(await api.updateViewGroup(id, { layout }, options));
        } catch (error) {
            // Deliberately not requeued: the next mutation schedules its own save with a newer
            // document, and retrying a stale one forever is how a broken layout becomes permanent.
            report("Could not save your layout", error);
        }
    };
    const queued = (inFlight.get(id) ?? Promise.resolve()).then(run, run);
    inFlight.set(id, queued);
    return queued;
}

/**
 * Writes every pending change now. Called on the way out of the page with `keepalive`, which is what
 * lets a fetch outlive the document that started it — an ordinary request is cancelled on unload,
 * and the last thing the user did would be the one thing that did not survive the reload.
 */
export async function flushLayout(options: { keepalive?: boolean } = {}): Promise<void> {
    for (const [id, pending] of timers) {
        clearTimeout(pending);
        timers.delete(id);
    }
    await Promise.all([...dirty].map((id) => save(id, options)));
}

document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
        void flushLayout({ keepalive: true });
    }
});

// `pagehide` rather than `beforeunload`: it is the one that fires on mobile Safari, and the one that
// fires when the page goes into the back/forward cache instead of being torn down.
window.addEventListener("pagehide", () => {
    void flushLayout({ keepalive: true });
});

// --- internals --------------------------------------------------------------------------------------

/**
 * Whose local groups these are. Signed out — which only happens on the way to the login screen, with
 * the shell already unmounted — everything lands under one anonymous key that is never read back.
 */
function localOwner(): string {
    return currentUser.value?.id ?? "anonymous";
}

/**
 * Writes every unpinned group to this browser's storage, as one value.
 *
 * All of them rather than the one that changed, because they are stored as one array: reading,
 * splicing and writing back per group would cost the same and would be a merge, which is a thing to
 * get wrong. There are at most a handful, and the write is debounced by {@link schedule} exactly as
 * the API call is.
 */
function persistLocal(): void {
    writeLocalGroups(
        localOwner(),
        viewGroups.value.filter((group) => isLocalGroupId(group.id))
    );
}

/**
 * Writes a group from the server into the cache. A group with an unsaved layout keeps the local one:
 * the response we are adopting was serialised before our debounce fired, and letting it win would
 * undo the change the user is looking at.
 */
function adopt(group: ViewGroup): void {
    const local = dirty.has(group.id) ? groupsById.get(group.id)?.layout : undefined;
    groupsById.set(group.id, local ? { ...group, layout: local } : group);
}

function report(message: string, error: unknown): void {
    logger.warn(message, error);
    const detail = error instanceof ApiRequestError ? error.message : undefined;
    toast.error(message, detail ? { description: detail } : undefined);
}
