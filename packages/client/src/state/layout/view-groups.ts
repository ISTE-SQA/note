import type { LabelColor } from "@note/protocol";
import { connection } from "@/lib/connection";
import { isLocalGroupId, newLocalGroupId, readLayoutDrafts, readLocalGroups } from "@/lib/local-view-groups";
import { logger } from "@/lib/logger";
import * as tree from "@/lib/layout-tree";
import { api } from "@/state/auth";
import { reportFailure } from "@/state/failure-toast";
import { dissolveThinFolders } from "@/state/layout/folders";
import { adopt, cancelSave, forgetDraft, localOwner, patchGroup, persistLocal } from "@/state/layout/persistence";
import {
    activeGroup,
    activeGroupId as activeId,
    drafts,
    forgetClosedTabs,
    groupsById,
    isEmptyWorkspace,
    layoutReady,
    openGroups,
    savedLayouts,
    viewGroups
} from "@/state/layout/store";
import { appendAfter } from "@note/container-model";
import { emptyLayout, validateLayout, type ViewGroup, type ViewGroupUpdateRequest } from "@note/protocol";
import { watch } from "vue";
import { toast } from "vue-sonner";

/**
 * The workspaces themselves (Note.md §6.1): loading them once and again after a change elsewhere,
 * making, switching, closing, deleting and saving one, and what the window shows once one is gone.
 *
 * A module of its own because it is the lifecycle of a workspace as a whole, where `state/layout.ts`
 * is what happens inside the one in front. It registers the socket listener and the reconnect watcher
 * that re-read the list.
 */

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
        reportFailure("Could not load your saved workspaces", error);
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
async function createViewGroup(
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
        reportFailure("Could not create a workspace", error);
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
export async function ensureActive(): Promise<ViewGroup | undefined> {
    await ensureViewGroupsLoaded();
    return activeGroup.value ?? (await createViewGroup());
}

/**
 * Brings a workspace to the front and opens it if it was closed.
 *
 * The switch is local and immediate; the server is told afterwards and not awaited. Not told at all:
 * a second switch to an open workspace within the same second, and any switch to a local workspace,
 * which is saved on this device instead.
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
        reportFailure("Could not switch to that workspace", error);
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
        reportFailure("Could not close that workspace", error);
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
        reportFailure("Could not delete that workspace", error);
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
async function saveViewGroupAsPinned(id: string): Promise<void> {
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
        reportFailure("Could not save that workspace", error);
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
        reportFailure("Could not save that workspace", error);
    }
}
