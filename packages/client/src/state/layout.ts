import type { LabelColor } from "@note/protocol";
import { ApiRequestError } from "@/lib/api";
import { connection } from "@/lib/connection";
import {
    isLocalGroupId,
    newLocalGroupId,
    readLayoutDrafts,
    readLocalGroups,
    writeLayoutDrafts,
    writeLocalGroups
} from "@/lib/local-view-groups";
import { describeFailure } from "@/lib/offline";
import { logger } from "@/lib/logger";
import { shellEvents } from "@/lib/shell-events";
// A namespace import, unusually for this codebase: the store's own exports are `closeTab`,
// `moveTab`, `setSizes` and friends — the same names the pure module uses — and aliasing eight of
// them one by one reads far worse than `tree.` at the call site.
import * as tree from "@/lib/layout-tree";
import { api, currentUser } from "@/state/auth";
import { compact } from "@/state/compact";
import { retainContainerSearches } from "@/state/container-search";
import { retainViews, paneViewKey, tabViewKey } from "@/state/view-state";
import { popViewStep, retainViewSteps } from "@/state/tab-history";
import { appendAfter, between, compareSiblings } from "@note/container-model";
import { emptyLayout, validateLayout, type Layout, type ViewGroup, type ViewGroupUpdateRequest } from "@note/protocol";
import { computed, reactive, ref, watch, type ComputedRef } from "vue";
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
 *   A splitter drag emits a layout per frame; none of them may become a write, and the last one must
 *   survive the tab being closed — hence {@link flushLayout} and the listeners on the way out.
 * - **Failure.** The same `report()` toast-and-log as the container store.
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
 */

/** How long a burst of mutations is allowed to coalesce before it is written back. */
const saveDelay = 600;

const groupsById = reactive(new Map<string, ViewGroup>());
const activeId = ref<string | undefined>(undefined);

/**
 * The saved workspaces whose arrangement in this browser is not the one on the server, keyed by id.
 *
 * Reactive because the rail marks them: a workspace with something to save says so, or "Save
 * workspace" is a menu item nobody can tell they need. Written to local storage alongside the
 * unpinned workspaces, and cleared the moment the arrangement is saved.
 */
const drafts = reactive(new Map<string, Layout>());

/**
 * What each saved workspace looks like *as saved*, straight from the server and never overlaid.
 *
 * Kept because closing one throws the draft away and puts the saved arrangement back on screen, and
 * the only other copy of it is a request away — the layout in `groupsById` is the working one.
 *
 * There is no "unsaved" mark drawn from it any more: a workspace in use differs from its saved
 * arrangement nearly all the time, so a tile marked for that was marked permanently and said nothing.
 */
const savedLayouts = new Map<string, Layout>();

/** A workspace with nothing open in it. It cannot be saved, and there is never more than one. */
export function isEmptyWorkspace(group: ViewGroup): boolean {
    return tree.tabCount(group.layout) === 0;
}

/** Every workspace this account has, open or not, in rail order. */
export const viewGroups: ComputedRef<ViewGroup[]> = computed(() => [...groupsById.values()].sort(compareSiblings));
/** The workspaces on the rail right now — the ones a window can switch between. */
export const openGroups: ComputedRef<ViewGroup[]> = computed(() => viewGroups.value.filter((group) => group.open));
/** The workspaces kept by "Save workspace" (ADR 0008), whether or not they are open. */
export const savedGroups: ComputedRef<ViewGroup[]> = computed(() => viewGroups.value.filter((group) => group.pinned));

export const activeGroupId = activeId;
/** The workspace in front, or `undefined` while the rail's `+` (the start page) is selected. */
export const activeGroup: ComputedRef<ViewGroup | undefined> = computed(() =>
    activeId.value ? groupsById.get(activeId.value) : undefined
);
/** The pane tree of the workspace in front — what every tab and pane mutation below edits. */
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
/**
 * The tab the focused pane is showing, for anything that needs to name the *view* rather than what is
 * in it — the search panel is keyed by view (ADR 0059), so `Ctrl+F` has to resolve one.
 */
export const activeTabId: ComputedRef<string | undefined> = computed(() => {
    const layout = activeLayout.value;
    // `activeTabId` on a pane is nullable — a pane with no tabs at all shows the start page — and
    // "no tab" is one answer here rather than two.
    return (layout ? tree.activePane(layout)?.activeTabId : undefined) ?? undefined;
});

/**
 * The container in the focused pane's front tab. The orphaned comment above {@link activeTabId} ("The
 * container the focused pane is showing…") is this one's, including when it is `undefined`.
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
 * The tab currently being dragged. Ephemeral shell state rather than part of the document, shared
 * between the tab strip that started the drag and the pane body that may end it, exactly as
 * `components/sidebar/state.ts` does for rows.
 *
 * The ref exists *as well as* the drag's flavour because `dataTransfer.getData` returns nothing
 * during `dragover` — the flavour is all a drop target can see there, and the payload has to come
 * from here.
 */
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
    // The working arrangements of the saved workspaces, read before the listing so that `adopt` has
    // them in hand: a saved workspace comes back from the server as it was *saved*, and what this
    // browser was last looking at is here.
    for (const [id, layout] of readLayoutDrafts(localOwner())) {
        drafts.set(id, layout);
    }
    try {
        /*
         * **Asked once** (ADR 0135). Until this answers the pane area is a skeleton — `LayoutRoot`
         * draws one while `layoutReady` is false — and a desktop app answers it from its copy with no
         * round trip. A write anywhere else says `readChanged`, and {@link rereadViewGroups} adopts.
         */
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
    }
    // Nothing open is a state of its own: the new-workspace page, with the rail's `+` standing for it
    // (§6.1). A saved workspace is *not* opened on the user's behalf — a workspace opens because
    // somebody opened it — and nothing is created either, because an empty workspace is not a thing.
    layoutReady.value = true;
}

/**
 * The saved workspaces again, because a write somewhere else moved them (ADR 0135) or because the
 * socket was down and nobody could say.
 *
 * `adopt` is how a group arrives from anywhere and keeps this window's own arrangement, so a group
 * saved on another device appears in the rail and nothing on screen moves. Not before the first load
 * has answered: that one is on its way and says the same thing.
 */
async function rereadViewGroups(): Promise<void> {
    if (!layoutReady.value) {
        return;
    }
    try {
        for (const group of await api.listViewGroups()) {
            adopt(group);
        }
    } catch (error) {
        // Quiet: what is on screen is still right, and the next change or reconnect asks again.
        logger.debug("could not re-read the saved workspaces", error);
    }
}

connection.on((message) => {
    if (message.channel === "notify" && message.type === "readChanged" && message.read === "viewGroups") {
        void rereadViewGroups();
    }
});

let connectedBefore = false;
watch(connection.state, (state, previous) => {
    if (state === "open" && previous !== "open") {
        if (connectedBefore) {
            void rereadViewGroups();
        }
        connectedBefore = true;
    }
});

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
            color: null,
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

/**
 * Goes to the **new-workspace page**: the rail's `+`, which is a place rather than a button that makes
 * something (§6.1).
 *
 * Nothing is created and nothing is closed. The window shows the start page, and the first thing opened
 * from it is what brings a workspace into existence — so a person who presses `+` and changes their
 * mind has not left a nameless empty tile behind, which is what pressing it used to do.
 */
export function newWorkspacePage(): void {
    activeId.value = undefined;
}

/**
 * The workspace to open something into: the active one, or a new one because there is none.
 *
 * This is the other half of "there are no empty workspaces". A workspace is created by opening
 * something, never by asking for a workspace, so every path that opens anything comes through here.
 */
async function ensureActive(): Promise<ViewGroup | undefined> {
    await ensureViewGroupsLoaded();
    return activeGroup.value ?? (await createViewGroup());
}

/**
 * Brings a workspace to the front and opens it if it was closed.
 *
 * The switch is local and immediate; the server is told afterwards and not awaited, and a second switch
 * within the same second is not reported at all.
 */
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
    // Not awaited: the switch is already complete here, and the server only records which workspace
    // was last in front. Waiting for it held the phone's workspace screen up for a round trip — seconds
    // on a mobile network — while the card grid redrew for the workspace being left for. `adopt` keeps
    // any layout edited in the meantime, so a late answer cannot undo what was opened since.
    void api.updateViewGroup(id, patch).then(adopt, (error: unknown) => {
        report("Could not switch to that workspace", error);
    });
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
    cancelSave(id);
    if (group.pinned) {
        /*
         * **Closing a saved workspace puts it back to what was saved.**
         *
         * The draft is what *this window* was doing with it, and closing it is the end of that: opening
         * it again is asking for the arrangement that was kept, not for the four tabs somebody was
         * halfway through when they shut it. Which is also what makes closing the way out of a working
         * copy you did not want — otherwise a workspace could only ever be got back by editing local
         * storage. A reload is not a close, and keeps the draft.
         */
        drafts.delete(id);
        persistLocal();
        groupsById.set(id, { ...group, open: false, layout: savedLayouts.get(id) ?? group.layout });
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
            adopt(await api.updateViewGroup(id, { open: false }));
        } else {
            await api.deleteViewGroup(id);
        }
    } catch (error) {
        report("Could not close that workspace", error);
    }
}

/**
 * "Close others" and "Close all", from the rail's menu.
 *
 * One at a time and in order rather than all at once: {@link closeViewGroup} is a PATCH or a DELETE
 * per workspace and picks the successor to show as it goes, so a parallel volley would race over
 * which one the window lands in. The active one goes **last** for the same reason — closing it first
 * makes the shell hop through every workspace that is about to close on its way to the `+`.
 */
export async function closeOtherViewGroups(id: string): Promise<void> {
    await closeGroups(openGroups.value.filter((group) => group.id !== id));
}

/** Closes every open workspace, leaving the window on the rail's `+`. See {@link closeOtherViewGroups}. */
export async function closeAllViewGroups(): Promise<void> {
    await closeGroups(openGroups.value);
}

async function closeGroups(targets: readonly ViewGroup[]): Promise<void> {
    if (targets.length === 0) {
        return;
    }
    /*
     * **Nothing is asked.** This used to put a dialog up when more than one workspace was closing and
     * any of them was unsaved, on the grounds that an unsaved workspace closing is it being deleted
     * (§6.1). What that overstates is the loss: a workspace is an arrangement of tabs, the containers
     * in them are untouched, and the ones that were open are a keystroke away in Recents. Weighed
     * against a dialog in front of every "Close others" — the everyday way to tidy up — the question
     * is not worth asking, and it was answered the same way every time.
     */
    const ordered = [...targets].sort(
        (left, right) => Number(left.id === activeId.value) - Number(right.id === activeId.value)
    );
    for (const group of ordered) {
        await closeViewGroup(group.id);
    }
}

/**
 * Removes a workspace for good, saved or not, and moves the window to the most recent other one if it
 * was in front. A failed DELETE is reported, not thrown: the workspace is already gone from this window.
 */
export async function deleteViewGroup(id: string): Promise<void> {
    if (!groupsById.has(id)) {
        return;
    }
    cancelSave(id);
    drafts.delete(id);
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

/**
 * Picks what to show once `closed` is gone: the workspace used most recently before it, or the
 * new-workspace page when there is none.
 *
 * Nothing is created here. A fresh workspace in place of the one just closed is a tile that appears
 * because something disappeared, and there is nothing in it — the `+` says the same thing without
 * pretending to be a place.
 */
async function succeed(closed: string): Promise<void> {
    const next = mostRecent(openGroups.value.filter((group) => group.id !== closed));
    if (next) {
        await activateViewGroup(next.id);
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
    if (isEmptyWorkspace(group)) {
        // Every route to "this one is worth keeping" comes through here, so this is where the refusal
        // belongs — said out loud rather than as a disabled menu item, because the caller may be a
        // keystroke or a command with nothing to grey out.
        toast.info("There is nothing open in this workspace to save");
        return;
    }
    if (!isLocalGroupId(id)) {
        await patchGroup(
            id,
            { pinned: true },
            (current) => ({ ...current, pinned: true }),
            "Could not save that workspace"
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
 * Name, icon and colour in one write, because they are asked for in one dialog.
 *
 * Three separate patches would be three round trips, three optimistic updates and three chances for
 * the rail to flicker through a half-applied state on a slow link.
 */
export async function updateViewGroupAppearance(
    id: string,
    patch: { name?: string; icon?: string | null; color?: LabelColor | null }
): Promise<void> {
    await patchGroup(id, patch, (group) => ({ ...group, ...patch }), "Could not save that workspace");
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
 * Releases the view state (`state/view-state.ts`) and the search panel
 * (`state/container-search.ts`) of every tab that is no longer open anywhere.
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
    retainViewSteps(live);
    // The same set and the same keys, and a separate call because this one has something to close:
    // a panel holds a search controller, which holds a watcher and possibly a request in flight.
    retainContainerSearches(live);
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
            save(id);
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

/**
 * Writes an arrangement back — to this browser, and only to this browser.
 *
 * Nothing here goes to the server: a saved workspace's panes cross the wire when somebody asks
 * (`saveWorkspace`) and at no other time (ADR 0008). It is synchronous for the same reason, which is
 * what makes the flush on the way out of the page a plain call rather than a request racing the
 * document that started it.
 */
function save(id: string): void {
    if (!dirty.delete(id)) {
        return;
    }
    const group = groupsById.get(id);
    if (!group) {
        return;
    }
    const layout = group.layout;
    const problem = validateLayout(layout);
    if (problem) {
        // A bug in the layout engine. Reporting it here — where the tree that caused it is still in
        // memory — is worth much more than the 400 the server would answer with in half a second.
        logger.error("refusing to save a layout that is not a tree", problem, layout);
        return;
    }
    if (!isLocalGroupId(id)) {
        drafts.set(id, layout);
    }
    persistLocal();
}

/**
 * Saves the workspace's arrangement to the account — the context menu's "Save workspace", and the only
 * thing that writes a layout to the server.
 *
 * It is also what *makes* a workspace saved: an unpinned one lives in this browser alone, so saving it
 * is a POST that creates the row and changes its id. Either way the draft is done with afterwards.
 *
 * **An empty workspace cannot be saved.** A saved workspace is an arrangement worth coming back to, and
 * one with nothing open in it is the start page with a name — indistinguishable from the fresh one the
 * `+` button hands out, and cluttering the rail with copies of nothing.
 */
export async function saveWorkspace(id: string): Promise<void> {
    const group = groupsById.get(id);
    if (!group) {
        return;
    }
    if (isLocalGroupId(id) || !group.pinned) {
        await saveViewGroupAsPinned(id);
        return;
    }
    if (isEmptyWorkspace(group)) {
        toast.info("There is nothing open in this workspace to save");
        return;
    }
    const layout = group.layout;
    if (validateLayout(layout)) {
        return;
    }
    cancelSave(id);
    try {
        adopt(await api.updateViewGroup(id, { layout, pinned: true }));
        forgetDraft(id);
    } catch (error) {
        report("Could not save that workspace", error);
    }
}

function forgetDraft(id: string): void {
    if (drafts.delete(id)) {
        persistLocal();
    }
}

/**
 * Writes every pending arrangement now, rather than at the end of the debounce.
 *
 * Called on the way out of the page. It used to need `keepalive` — the flag that lets a fetch outlive
 * the document that started it — because this went to the server; local storage is written there and
 * then, so leaving is no longer a race.
 */
export function flushLayout(): void {
    for (const [id, pending] of timers) {
        clearTimeout(pending);
        timers.delete(id);
    }
    for (const id of [...dirty]) {
        save(id);
    }
}

document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
        flushLayout();
    }
});

// `pagehide` rather than `beforeunload`: it is the one that fires on mobile Safari, and the one that
// fires when the page goes into the back/forward cache instead of being torn down.
window.addEventListener("pagehide", () => {
    flushLayout();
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
    const owner = localOwner();
    writeLocalGroups(
        owner,
        viewGroups.value.filter((group) => isLocalGroupId(group.id))
    );
    writeLayoutDrafts(owner, drafts);
}

/**
 * Writes a group from the server into the cache, **keeping this browser's arrangement**.
 *
 * Two reasons a response must not bring a layout with it. A saved workspace on the server is the
 * arrangement as it was last saved, and what is on screen is the draft this browser is working in; and
 * even without a draft, a response was serialised before whatever the user did half a second ago. So
 * the server is authoritative about everything *except* the panes, which are the one thing it is
 * always slightly behind on.
 */
function adopt(group: ViewGroup): void {
    savedLayouts.set(group.id, group.layout);
    /*
     * **The arrangement on screen first, the draft only when nothing is pending.** The draft is what
     * {@link save} last wrote, a debounce behind the working layout, so while the group is dirty it is
     * the *older* of the two. It used to win anyway, and the commonest response of all is the one
     * that brought it in: `activateViewGroup`'s PATCH answers well inside the debounce, so a switch
     * followed at once by a tab — what a notification does in `openWhereShown` — landed in the right
     * saved workspace with the tab it had before, and the pending save then wrote that back.
     */
    const working = (dirty.has(group.id) ? groupsById.get(group.id)?.layout : undefined) ?? drafts.get(group.id);
    groupsById.set(group.id, working ? { ...group, layout: working } : group);
}

function report(message: string, error: unknown): void {
    logger.warn(message, error);
    /*
     * An offline failure gets the words the app wrote for it, and the line about whether waiting
     * helps (`describeFailure`). Everything else keeps the platform's own message. Before the
     * envelope was fixed both arrived here as `Request failed with 503`, so a toast reporting a
     * container that would not load said the same thing whether the copy was mid-pass, whether the
     * route needs the server, or whether something was actually broken.
     */
    const offline = describeFailure(error);
    if (offline) {
        toast.error(offline.headline, offline.detail ? { description: offline.detail } : undefined);
        return;
    }
    const detail = error instanceof ApiRequestError ? error.message : undefined;
    toast.error(message, detail ? { description: detail } : undefined);
}
