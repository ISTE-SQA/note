import { isLocalGroupId, writeLayoutDrafts, writeLocalGroups } from "@/lib/local-view-groups";
import { logger } from "@/lib/logger";
import { api, currentUser } from "@/state/auth";
import { reportFailure } from "@/state/failure-toast";
import { drafts, groupsById, savedLayouts, viewGroups } from "@/state/layout/store";
import { validateLayout, type ViewGroup, type ViewGroupUpdateRequest } from "@note/protocol";

/**
 * How a workspace is written back: its arrangement to this browser on a debounce, flushed on the way
 * out of the page; its metadata optimistically, to the server or to this browser; and a group the
 * server answers with adopted without letting it overwrite the arrangement on screen.
 *
 * A module of its own because the debounce, the drafts and `adopt` are one protocol — `adopt` asks
 * whether a write is pending to decide whose arrangement wins — and every other layout module goes
 * through it rather than touching storage or the server's answers itself.
 */

/** How long a burst of mutations is allowed to coalesce before it is written back. */
const saveDelay = 600;

// --- persistence ------------------------------------------------------------------------------------

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const dirty = new Set<string>();

/** Marks a workspace's arrangement as changed and (re)starts its debounce; the write is {@link save}. */
export function schedule(id: string): void {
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

/** Drops a workspace's pending arrangement write, for a workspace that is closing or being saved. */
export function cancelSave(id: string): void {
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

/** Throws a saved workspace's draft away once the server holds that arrangement. */
export function forgetDraft(id: string): void {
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
function flushLayout(): void {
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
export function localOwner(): string {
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
export function persistLocal(): void {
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
export function adopt(group: ViewGroup): void {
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

/** Optimistic, with a rollback: none of these can fail structurally, and the rail must not lag. */
export async function patchGroup(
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
        reportFailure(message, error);
    }
}
