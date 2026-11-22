import { bootMark } from "@/lib/boot-timeline";
import { api, currentUser } from "@/state/auth";
import { ApiRequestError } from "@/lib/api";
import { connection } from "@/lib/connection";
import { sharedRead } from "@/lib/shared-read";
import { reportFailure } from "@/state/failure-toast";
import {
    cache,
    childIds,
    childPages,
    containersById,
    expanded,
    forget,
    loadedChildren,
    loadingChildren,
    nextChildCursor,
    resolve,
    rootIds,
    rootsLoaded,
    rootsLoading
} from "@/state/containers/cache";
import { outOfReach } from "@/state/containers/lookup";
import { compareSiblings } from "@note/container-model";
import type { ChildrenSort, Container, ContainerPage, SortDirection } from "@note/protocol";

/**
 * Listing levels (Note.md §6.2, ADR 0135): the roots and the level under this account's own root, a
 * level's first page and the pages after it, and one page of a level the way a view asks for it.
 *
 * A module of its own because paging is a protocol with state of its own — the listing in flight per
 * level, so a second caller waits for it rather than skipping it — and everything here goes through
 * that one bookkeeping. The cursors and page counts live in the cache, because `forget` clears them.
 */

// --- loading ----------------------------------------------------------------------------------------

/**
 * The roots, and the one level under this account's own root.
 *
 * The private root is never drawn, so nobody will ever expand it — and an unexpanded root is an empty
 * sidebar. Its one level is fetched here instead, which keeps every *other* level lazy (§6.2).
 *
 * The sidebar and the picker both call this on mount; once the roots are in, a second call is nothing.
 * `force` is the reconnect, which is the one moment the answer may have changed underneath us.
 */
export async function loadRoots(force = false): Promise<void> {
    if (rootsLoading.value || (rootsLoaded.value && !force)) {
        return;
    }
    if (connection.scope.value !== undefined) {
        // A render token is scoped to one container (ADR 0006): a scoped shell draws no tree.
        return;
    }
    rootsLoading.value = true;
    outOfReach.clear();
    try {
        // One read (ADR 0135). A desktop window is answered from its copy when the copy holds this
        // account's own root, and by the server otherwise; either way it is the answer.
        const items = await api.listRoots();
        adoptRoots(items);

        const home = items.find((item) => item.ownerId === currentUser.value?.id);
        if (home) {
            expanded.add(home.id);
            await loadChildren(home.id, force);
        }
    } catch (error) {
        reportFailure("Could not load the container tree", error);
    } finally {
        rootsLoading.value = false;
    }
}

function adoptRoots(items: readonly Container[]): void {
    for (const item of items) {
        cache(item);
    }
    rootIds.value = items.map((item) => item.id);
    rootsLoaded.value = true;
    bootMark("tree", { roots: items.length });
}

/**
 * Fetches a container's children unless they are already cached. For a view that browses the tree
 * without *being* the sidebar — the container picker — which needs the loading but not the sidebar's
 * expansion state.
 */
export function ensureChildren(parentId: string): Promise<void> {
    return loadChildren(parentId);
}

/**
 * How many children a request asks for. The server's maximum, because the cost of a level is round
 * trips rather than rows.
 */
const PAGE = 500;

/** Whether the server has more children of this container than the store has asked for. */
export function hasMoreChildren(id: string): boolean {
    return nextChildCursor.has(id);
}

function rememberCursor(parentId: string, cursor: string | undefined): void {
    if (cursor) {
        nextChildCursor.set(parentId, cursor);
    } else {
        nextChildCursor.delete(parentId);
    }
}

/**
 * The listing in flight for a level, so that a second caller can **wait** for it rather than skip it.
 *
 * `loadingChildren` says whether a level is busy, which is what a spinner needs and all it needs.
 * Paging down to a particular row (`loadPathTo`, state/containers.ts) needs the other thing: opening a row starts its
 * listing with `void loadChildren(...)`, so by the time anybody wants to know whether the row is in
 * that level there is no promise left to await and the answer would be "no" for one more tick.
 */
export const childrenInFlight = new Map<string, Promise<void>>();

function track(parentId: string, work: () => Promise<void>): Promise<void> {
    const promise = work().finally(() => {
        if (childrenInFlight.get(parentId) === promise) {
            childrenInFlight.delete(parentId);
        }
    });
    childrenInFlight.set(parentId, promise);
    return promise;
}

/**
 * The **first** page of a level, or as many pages as it had before when refreshing.
 *
 * The rest of a large level arrives through {@link loadMoreChildren} as it is scrolled, so what a
 * person waits for is one request rather than the size of the folder. A refresh takes the pages the
 * level already had rather than dropping back to one, so a list does not shorten under a reader.
 */
export function loadChildren(parentId: string, force = false): Promise<void> {
    const running = childrenInFlight.get(parentId);
    if (running) {
        return running;
    }
    if (!force && loadedChildren.has(parentId)) {
        return Promise.resolve();
    }
    return track(parentId, () => listFirstPages(parentId, force));
}

async function listFirstPages(parentId: string, force: boolean): Promise<void> {
    loadingChildren.add(parentId);
    try {
        const listed = await listPages(parentId, force ? pagesHeld(parentId) : 1);
        childPages.set(parentId, listed.taken);
        rememberCursor(parentId, listed.after);
        adoptChildren(parentId, listed.items);
    } catch (error) {
        // Access revoked, or the container is gone: it is no longer part of this user's tree, which is
        // a fact rather than a failure, and not something to raise a toast about.
        if (error instanceof ApiRequestError && (error.status === 403 || error.status === 404)) {
            forget(parentId);
            return;
        }
        reportFailure("Could not load the contents of that container", error);
    } finally {
        loadingChildren.delete(parentId);
    }
}

/** How many pages of a level to take again, bounded so a server handing out cursors cannot spin the tab. */
function pagesHeld(parentId: string): number {
    return Math.min(50, Math.max(1, childPages.get(parentId) ?? 1));
}

/** Up to `wanted` pages of a level. */
async function listPages(
    parentId: string,
    wanted: number
): Promise<{ items: Container[]; after: string | undefined; taken: number }> {
    const items: Container[] = [];
    let after: string | undefined;
    let taken = 0;
    for (; taken < wanted; taken += 1) {
        const result = await api.listChildren(parentId, { limit: PAGE, after });
        items.push(...result.items);
        after = result.nextCursor ?? undefined;
        if (!after) {
            taken += 1;
            break;
        }
    }
    return { items, after, taken };
}

/**
 * The next page of a level already open, appended.
 *
 * Called by the sidebar when its window reaches the end of what has been fetched. It appends rather
 * than adopting, because adopting prunes anything not in the list it was given — which for a page is
 * every row above it.
 */
export function loadMoreChildren(parentId: string): Promise<void> {
    const after = nextChildCursor.get(parentId);
    if (!after) {
        return Promise.resolve();
    }
    // Somebody is already fetching this level: that is the next page, and asking again here would
    // either duplicate the request or — for a caller that then paged on — skip a page of the level.
    const running = childrenInFlight.get(parentId);
    if (running) {
        return running;
    }
    return track(parentId, () => listNextPage(parentId, after));
}

async function listNextPage(parentId: string, after: string): Promise<void> {
    loadingChildren.add(parentId);
    try {
        const result = await api.listChildren(parentId, { limit: PAGE, after });
        rememberCursor(parentId, result.nextCursor ?? undefined);
        childPages.set(parentId, (childPages.get(parentId) ?? 1) + 1);
        appendChildren(parentId, result.items);
    } catch (error) {
        reportFailure("Could not load the rest of that container", error);
    } finally {
        loadingChildren.delete(parentId);
    }
}

/** Adds a page to a level, leaving everything already there alone. */
function appendChildren(parentId: string, items: Container[]): void {
    for (const item of items) {
        cache(item);
    }
    const known = new Set(childIds.get(parentId) ?? []);
    const merged = [...(childIds.get(parentId) ?? [])];
    for (const item of items) {
        if (!known.has(item.id)) {
            merged.push(item.id);
        }
    }
    // Sorted rather than concatenated: a page arrives in order, but a container created while the level
    // was open is already in the list at a position the server has not been asked about.
    childIds.set(
        parentId,
        resolve(merged)
            .sort(compareSiblings)
            .map((item) => item.id)
    );
}

function adoptChildren(parentId: string, items: Container[]): void {
    const previous = childIds.get(parentId) ?? [];
    const kept = new Set(items.map((item) => item.id));
    for (const id of previous) {
        if (kept.has(id)) {
            continue;
        }
        const stale = containersById.get(id);
        if (stale && stale.parentId !== parentId) {
            // It moved to a parent we already know about; unlinking it here is enough, and dropping it
            // would throw away a subtree — and the selection — that is still perfectly valid.
            continue;
        }
        // Really gone from this listing: deleted, or no longer readable.
        forget(id);
    }
    for (const item of items) {
        cache(item);
    }
    childIds.set(
        parentId,
        [...items].sort(compareSiblings).map((item) => item.id)
    );
    loadedChildren.add(parentId);

    // Having listed them, we know the truth about the expander, whatever the parent's DTO claimed.
    const parent = containersById.get(parentId);
    if (parent && parent.hasChildren !== items.length > 0) {
        containersById.set(parentId, { ...parent, hasChildren: items.length > 0 });
    }
}

/**
 * One page of a level, in the shape `GET /api/containers/:id/children` answers — for the directory
 * view in the pane and the `children` call every plugin is handed.
 *
 * A request, with the server's own filter, order and keyset. The rows it returns are cached so that a
 * later lookup by id and the push both find them, but the sidebar's own levels are left alone: a
 * filtered or reordered page is not what a level is.
 *
 * **One read, answered by whoever holds the data** (ADR 0135): a desktop window's copy when it has
 * the level in full, the server otherwise. What changes afterwards is pushed, and a view that cares
 * re-reads on `onChanged`. The same page asked twice at once is one request ({@link sharedRead}).
 */
export async function listChildrenPage(
    parentId: string,
    ask: {
        after?: string | undefined;
        limit?: number | undefined;
        query?: string | undefined;
        sort?: ChildrenSort | undefined;
        dir?: SortDirection | undefined;
        type?: string | undefined;
    } = {}
): Promise<ContainerPage> {
    const limit = ask.limit ?? PAGE;
    const question = `children:${parentId}:${limit}:${ask.query ?? ""}:${ask.sort ?? ""}:${ask.dir ?? ""}:${ask.type ?? ""}:${ask.after ?? ""}`;
    return sharedRead(
        question,
        async () => {
            const page = await api.listChildren(parentId, { ...ask, limit });
            for (const item of page.items) {
                cache(item);
            }
            return page;
        },
        (page) => ({ ...page, items: [...page.items] })
    );
}
