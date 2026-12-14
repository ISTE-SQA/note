import { api, currentUser } from "@/state/auth";
import { connection } from "@/lib/connection";
import { forgetReads } from "@/lib/shared-read";
import { logger } from "@/lib/logger";
import { openMark } from "@/lib/open-trace";
import {
    askedWhetherEmpty,
    cache,
    childIds,
    childPages,
    containersById,
    doubtChildren,
    expanded,
    forget,
    homeContainer,
    loadedChildren,
    loadingChildren,
    markHasChildren,
    nextChildCursor,
    olderThanHeld,
    resolve,
    rootIds,
    rootsLoaded,
    selectedId,
    toAskWhetherEmpty
} from "@/state/containers/cache";
import { childrenInFlight, ensureChildren, loadChildren, loadRoots } from "@/state/containers/levels";
import { awaited, outOfReach } from "@/state/containers/lookup";
import { compareSiblings } from "@note/container-model";
import type { Container, SyncContainers } from "@note/protocol";
import { watch } from "vue";

/**
 * Keeping the cache true over time: placing a row a write answered with, applying pushed rows
 * (ADR 0103), listing again after a reconnect, and emptying everything when the account changes.
 *
 * A module of its own because it is the half of the store that runs without being called — a socket
 * listener and two watchers, registered when this module is evaluated — and the placement the
 * structural writes share with the push.
 */

// --- reconciliation ---------------------------------------------------------------------------------

/**
 * Puts a row this window has just been handed into the level it belongs to.
 *
 * The structural writes answer with the authoritative row, sort key and all, so the position it should
 * take is already known and re-listing the level would ask a question this window can answer. It is the
 * same {@link relink} the push uses. When the level has never been listed it is fetched — one page —
 * because these callers have just put something into a level they are about to show.
 */
export async function place(row: Container, previousParentId: string | null = null): Promise<void> {
    const wasKnown = containersById.has(row.id);
    cache(row);
    // The row as held, which is not `row` when a push has already brought a newer revision of it.
    const held = containersById.get(row.id);
    if (!held) {
        return;
    }
    relink(held, previousParentId, wasKnown);
    if (held.parentId !== null && !loadedChildren.has(held.parentId)) {
        await ensureChildren(held.parentId);
    }
}

/**
 * The same placement, for a write a **plugin** made (ADR 0135).
 *
 * `/table` in a document creates a `table` child and writes an embed for it in the same keystroke; the
 * card mounts and asks about a container this window was only told about by the write's answer. Placed
 * here, the lookup finds it; the pushed frame that follows is an upsert keyed by id.
 */
export function placeWritten(row: Container, previousParentId: string | null = null): void {
    void place(row, previousParentId);
}

/**
 * Applies a batch of pushed rows (ADR 0103).
 *
 * **What is dropped, and why that is not a gap.** The server sends a row to everyone who may read it,
 * which includes containers this window has never heard of and does not want in memory. So a row is
 * kept when this window already knows it, when its level is open, or when something on screen is
 * waiting for it ({@link awaited}); the rest is ignored. A level that is opened later is listed, and the
 * listing carries it.
 */
function applyPushed(batch: SyncContainers): void {
    for (const row of batch.rows) {
        // An older revision than the one held: a catch-up page read before a change it is delivered
        // after. Its deletion, too — a row restored since is not to be forgotten on its word.
        if (olderThanHeld(row)) {
            continue;
        }
        // Truthiness, not `!== null`: a row is in the trash when it says so, and a field an older server
        // did not send is not a deletion.
        if (row.deletedAt) {
            if (containersById.has(row.id)) {
                forget(row.id);
            }
            continue;
        }
        const known = containersById.get(row.id);
        const parentIsOpen = row.parentId !== null && loadedChildren.has(row.parentId);
        if (!known && !parentIsOpen && !awaited.has(row.id)) {
            // Not ours to hold. A parent that is merely *known* still learns it has something in it, so a
            // collapsed row grows a chevron — a document's sections are created by the server as you type
            // into a row nobody has expanded.
            if (row.parentId !== null && containersById.has(row.parentId)) {
                markHasChildren(row.parentId);
            }
            continue;
        }
        const previousParentId = known?.parentId ?? null;
        cache(row);
        if (containersById.has(row.id)) {
            relink(row, previousParentId, known !== undefined);
        }
    }
    for (const id of batch.removed) {
        // Not permission-filtered by the server, because there is no row left to check one against
        // (ADR 0103). A window acts on the ids it holds and ignores the rest.
        if (containersById.has(id)) {
            forget(id);
        }
    }
    /*
     * Containers a move or a withdrawn share took out of what this account reads (ADR 0103).
     *
     * They still exist — in somebody else's tree, exactly as they were — so nothing else will ever
     * mention them to this window: the feed's `removed` is tombstones only, and a row this reader may
     * not read is simply no longer sent. Since ADR 0135 every read is answered from what is held, so
     * without this the revoked subtree stayed navigable in open panes until a reload.
     *
     * Handled exactly as a removal is, and for the same reasons: unfiltered by the server, so a window
     * acts on the ids it holds and ignores the rest; and `forget` takes the descendants with it and
     * tells the plugins, which is what closes what was drawn from them. A descendant that is still
     * readable through a share of its own comes back the next time its level is listed, which is the
     * same path a container shared mid-session already arrives by.
     */
    for (const id of batch.unreadable ?? []) {
        if (containersById.has(id)) {
            forget(id);
        }
    }
}

/**
 * Puts a row in the right place among its siblings, and takes it out of where it was.
 *
 * The ordering is `compareSiblings`, the same comparison a listing is sorted by, so a container created
 * elsewhere lands where the next listing would have put it rather than at the end.
 */
function relink(row: Container, previousParentId: string | null, wasKnown: boolean): void {
    if (previousParentId !== null && previousParentId !== row.parentId) {
        const siblings = childIds.get(previousParentId);
        if (siblings) {
            childIds.set(
                previousParentId,
                siblings.filter((siblingId) => siblingId !== row.id)
            );
        }
        doubtChildren(previousParentId);
    }
    if (row.parentId === null) {
        // A root, and deliberately not added: `rootIds` is what `GET /api/containers/roots` answers, in
        // an order this window cannot reconstruct. A new one arrives with `loadRoots` on reconnect.
        return;
    }
    if (!loadedChildren.has(row.parentId)) {
        markHasChildren(row.parentId);
        return;
    }
    const siblings = childIds.get(row.parentId) ?? [];
    const next = wasKnown && siblings.includes(row.id) ? siblings : [...siblings, row.id];
    // Re-sorted even when the row was already there: a rename moves a row in a title-ordered listing.
    childIds.set(
        row.parentId,
        resolve(next)
            .sort(compareSiblings)
            .map((item) => item.id)
    );
    markHasChildren(row.parentId);
}

/**
 * The same question about many containers, as one request, after a reconnect.
 *
 * Runs over every container the tree is holding without a listing behind it — a tab opened by its own
 * link, anything under a collapsed parent. Through the **batch** route, so that "not yours any more"
 * arrives as an id missing from the map. A request that fails outright forgets **nothing**: a network
 * that dropped again mid-reconnect says nothing about who may read what.
 */
async function refreshAll(ids: readonly string[], why = "after reconnecting"): Promise<void> {
    if (ids.length === 0) {
        return;
    }
    let found: Map<string, Container>;
    try {
        found = await api.getContainers(ids, { background: true, chunk: REFRESH_CHUNK });
    } catch (error) {
        logger.warn(`could not refresh the tree ${why}`, error);
        return;
    }
    for (const id of ids) {
        const container = found.get(id);
        if (container) {
            cache(container);
        } else {
            forget(id);
        }
    }
}

connection.on((message) => {
    if (message.channel === "sync" && message.type === "containers") {
        applyPushed(message);
        for (const row of message.rows) {
            if (row.parentId !== null) {
                forgetReads(`children:${row.parentId}:`);
            }
        }
    } else if (message.channel === "system" && message.type === "containerChanged") {
        // Before any view hears of it — this listener is registered first — so a listing a view starts
        // in answer to this change is a new request, not one that left before the change was made.
        if (message.parentId) {
            forgetReads(`children:${message.parentId}:`);
        }
        if (message.change === "aclChanged" || message.change === "moved") {
            recheckBeneath(message.containerId);
        }
    }
});

/**
 * **A grant reaches everything beneath it, and the push carries only the container it is on.**
 *
 * `permission` on a row is the reader's, inherited down the tree, and a grant changed on a folder is
 * announced with that folder's row alone (ADR 0103) — so a share widened from view to edit left every
 * open view of its children read-only until a reload (2026-12-14). A move into or out of a shared
 * folder is the same change by another road. So the rows held beneath it are asked again, through the
 * batch route `refreshAll` uses: one that answers is the reader's level now, one that does not is no
 * longer theirs and is dropped.
 *
 * Coalesced over {@link RECHECK_DELAY_MS}, because grants arrive in bursts — a share dialog saving a
 * list of people is one change per person — and the descendants are worked out when it fires, so a
 * row that arrived in the meantime is asked about too. Background priority: nothing waits on it.
 */
function recheckBeneath(containerId: string): void {
    toRecheckBeneath.add(containerId);
    recheckTimer ??= setTimeout(() => {
        recheckTimer = undefined;
        const ids = heldBeneath(toRecheckBeneath);
        toRecheckBeneath.clear();
        void refreshAll(ids, "after a grant changed above it");
    }, RECHECK_DELAY_MS);
}

/** The ids of every row held below any of `tops`, walked through the cache's `parentId`s, tops excluded. */
function heldBeneath(tops: ReadonlySet<string>): string[] {
    const children = new Map<string, string[]>();
    for (const container of containersById.values()) {
        if (container.parentId !== null) {
            const siblings = children.get(container.parentId);
            if (siblings) {
                siblings.push(container.id);
            } else {
                children.set(container.parentId, [container.id]);
            }
        }
    }
    const found = new Set<string>();
    const stack = [...tops];
    while (stack.length > 0) {
        for (const child of children.get(stack.pop()!) ?? []) {
            if (!found.has(child) && !tops.has(child)) {
                found.add(child);
                stack.push(child);
            }
        }
    }
    return [...found];
}

/** Containers whose grants changed since the last re-check fired. See {@link recheckBeneath}. */
const toRecheckBeneath = new Set<string>();
/** The pending re-check of what is held beneath them. */
let recheckTimer: ReturnType<typeof setTimeout> | undefined;
/** How long a burst of grant changes is gathered before what is beneath them is asked about once. */
const RECHECK_DELAY_MS = 250;

/** The container ids whose levels are drawn open somewhere, whichever of the three trees opened them. */
function openLevels(): Set<string> {
    const open = new Set<string>();
    for (const key of expanded) {
        const id = key.replace(/^(favourites|shared):/, "");
        open.add(containersById.get(id)?.linkTo ?? id);
    }
    return open;
}

/**
 * Whether the socket has been open before. The first `open` is not a reconnect: the roots are usually
 * listed over HTTP before the socket finishes its handshake, and treating that `open` as a reconnect
 * listed everything twice on every page load.
 */
let connectedOnce = false;

/**
 * A reconnect means every change frame in between was missed, so what is on screen is listed again.
 *
 * Only what is **open**: a level listed earlier and since collapsed is marked stale instead, and is
 * listed afresh when it is next opened. Lazy loading is not undone by a reconnect.
 */
watch(connection.state, (state, previous) => {
    // In an open's trace (2026-11-21): the fourth export had up to fourteen reconnect refreshes in
    // one open, which only a socket going down and up again several times explains.
    openMark("socket", { state, previous });
    if (state !== "open" || previous === "open") {
        return;
    }
    const reconnected = connectedOnce;
    connectedOnce = true;
    if (reconnected) {
        catchUpAfterGap();
    }
    if (!reconnected || !rootsLoaded.value) {
        return;
    }
    void (async () => {
        await loadRoots(true);
        const home = homeContainer.value?.id;
        const open = openLevels();
        for (const id of [...loadedChildren]) {
            if (id === home) {
                continue;
            }
            if (open.has(id) && containersById.has(id)) {
                await loadChildren(id, true);
            } else {
                loadedChildren.delete(id);
            }
        }
        /*
         * And everything the levels above did not cover: a container reached by its own link, or one
         * whose parent is collapsed, is cached without any listing standing behind it — so a tab showing
         * one would go on showing it long after it had been deleted.
         *
         * **Later, and behind everything else** (2026-11-21). A phone reconnects when it wakes, which
         * is when a notification is tapped, and this was hundreds of ids in batches of a hundred, each
         * ~0.7 s of the copy's single database connection, ahead of the reads the tap was waiting on
         * (fourth export: up to five in one open). Nothing on screen depends on it, so it waits for the
         * reconnect to settle, one sweep for any number of reconnects, and asks as housekeeping.
         */
        clearTimeout(orphanSweep);
        orphanSweep = setTimeout(() => {
            const orphans = [...containersById.values()].filter(
                (container) => container.parentId && !loadedChildren.has(container.parentId)
            );
            void refreshAll(orphans.map((container) => container.id));
        }, ORPHAN_SWEEP_DELAY_MS);
    })();
});

/**
 * **What changed while the socket was down, as changes** (ADR 0135 §6, 2026-12-14).
 *
 * Relisting the open levels (above) keeps the sidebar right, and nothing else: a plugin's view hears
 * of a change only as `onChanged`, and a browser tab had no catch-up to make one from. A mail read on
 * the phone while a laptop slept stayed bold in the folder on screen until the page was reloaded —
 * and so did every row, chat room and calendar drawn from containers, for whatever changed in the gap.
 *
 * So a tab asks the server for the feed from where its last socket was told it stood. The answer is
 * the desktop app's catch-up: frames with a watermark, applied by `applyPushed` and turned into
 * nudges for the plugins (`catchUpNudges`, `contentNudges`) exactly as the desktop's are. It may
 * repeat what was pushed live before the drop, which is an upsert and a redraw.
 *
 * Nothing to ask from when the last socket named no position: a first connection, an older server,
 * a render token's socket, or a window of the desktop app, whose own process catches it up.
 */
function catchUpAfterGap(): void {
    const since = connection.resumeFrom;
    if (since === undefined || since <= 0 || connection.scope.value) {
        return;
    }
    connection.send({ channel: "sync", type: "containersSince", since });
}

/** The pending re-check of rows no listing stands behind. See the reconnect watcher above. */
let orphanSweep: ReturnType<typeof setTimeout> | undefined;
/** How long after a reconnect that re-check waits: past a notification's open, which is ~1–2 s. */
const ORPHAN_SWEEP_DELAY_MS = 8_000;
/** Ids per request in that re-check: each is one statement the copy cannot interrupt. */
const REFRESH_CHUNK = 20;

/**
 * Empties the tree. **A cache belongs to an account**: signing out and back in as somebody else must not
 * leave the first account's rows in a map the second one reads out of.
 *
 * Watched rather than called from `logout`, because `state/auth.ts` is upstream of this module.
 */
export function resetContainers(): void {
    clearTimeout(orphanSweep);
    clearTimeout(recheckTimer);
    recheckTimer = undefined;
    toRecheckBeneath.clear();
    containersById.clear();
    childIds.clear();
    rootIds.value = [];
    expanded.clear();
    loadingChildren.clear();
    loadedChildren.clear();
    childrenInFlight.clear();
    nextChildCursor.clear();
    childPages.clear();
    outOfReach.clear();
    toAskWhetherEmpty.clear();
    askedWhetherEmpty.clear();
    rootsLoaded.value = false;
    selectedId.value = undefined;
}

watch(currentUser, (now, before) => {
    if (before && now?.id !== before.id) {
        resetContainers();
    }
});
