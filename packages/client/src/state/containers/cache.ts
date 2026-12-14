import { api, currentUser } from "@/state/auth";
import { logger } from "@/lib/logger";
import { shellEvents } from "@/lib/shell-events";
import type { Container } from "@note/protocol";
import { computed, reactive, ref, type ComputedRef } from "vue";

/**
 * The container cache itself: every row this window has seen, the parent → children index, the
 * sidebar's open and loading sets, and the few writes that keep them consistent with each other —
 * {@link cache}, {@link forget}, {@link markHasChildren} and {@link doubtChildren}.
 *
 * A module of its own because every other part of the store — the listings, the lookups by id, the
 * push, the structural writes — reads and writes these same maps, and none of them may hold a copy.
 * What the sidebar reads off the cache (the roots, the top level, `childrenOf`) lives here with it.
 * `state/containers.ts` is the entry point and says what the store is for.
 */

/** Every container we have seen, whether or not it is currently visible. */
export const containersById = reactive(new Map<string, Container>());

/** parentId → child ids in tree order. Only present for parents whose children were fetched. */
export const childIds = reactive(new Map<string, string[]>());

/** Containers with no parent, as `GET /api/containers/roots` listed them: this account's own first. */
export const rootIds = ref<string[]>([]);

/** Ids the user has opened in the sidebar. */
export const expanded = reactive(new Set<string>());

/** Parents with a children request in flight. */
export const loadingChildren = reactive(new Set<string>());

/** Parents whose children have been fetched at least once; the guard that keeps loading lazy. */
export const loadedChildren = reactive(new Set<string>());

/** Whether a level's listing is on its way, so an open level draws "loading" rather than "empty". */
export function levelPending(id: string): boolean {
    return loadingChildren.has(id);
}

/** The selected sidebar row's id. Written by `select`, `forget` and `resetContainers` only. */
export const selectedId = ref<string | undefined>(undefined);
/** Whether the roots call is in flight. */
export const rootsLoading = ref(false);
/** Whether the roots have been listed since the tree was last emptied. */
export const rootsLoaded = ref(false);

/** The id of the selected sidebar row, read-only for everything outside the container store. */
export const selectedContainerId = computed(() => selectedId.value);

/** The top-level containers this account can see — its own root and the shared roots — resolved from the cache. */
export const roots: ComputedRef<Container[]> = computed(() => resolve(rootIds.value));

/**
 * The user's own root: the one private root every account has, as opposed to the shared roots beside it.
 *
 * The sidebar does not draw it as a row: it is the surface everything else sits on. Identified by
 * owner rather than by position, because a list order is not a contract.
 */
export const homeContainer: ComputedRef<Container | undefined> = computed(() =>
    roots.value.find((root) => root.ownerId === currentUser.value?.id)
);

/** Roots that belong to somebody else and are shared with this user. They *are* drawn as rows. */
export const sharedRoots: ComputedRef<Container[]> = computed(() =>
    roots.value.filter((root) => root.id !== homeContainer.value?.id)
);

/** The top level of the sidebar: what is directly inside the private root. */
export const topLevel: ComputedRef<Container[]> = computed(() =>
    homeContainer.value ? childrenOf(homeContainer.value.id) : []
);

/** True while the top level itself is still arriving — the roots call, or the listing under home. */
export const topLevelPending: ComputedRef<boolean> = computed(() => {
    if (!rootsLoaded.value || !homeContainer.value) {
        return rootsLoading.value || !rootsLoaded.value;
    }
    return loadingChildren.has(homeContainer.value.id) && topLevel.value.length === 0;
});

/** The loaded children of a container, in tree order. Empty until it has been expanded once. */
export function childrenOf(id: string): Container[] {
    return resolve(childIds.get(id) ?? []);
}

/** Whether the children of `id` have been listed at least once, so the cache rather than `hasChildren` is the truth. */
export function hasLoadedChildren(id: string): boolean {
    return loadedChildren.has(id);
}

/**
 * Whether to offer an expander. Once children have been loaded the cache knows the truth; before that
 * the server's `hasChildren` is trusted. Roots are always expandable, so that the tree is never a dead
 * end on first paint.
 */
export function isExpandable(container: Container): boolean {
    if (container.parentId === null || expanded.has(container.id)) {
        // An open row keeps its chevron even once it turns out to be empty, otherwise the only way to
        // close it again would be to reload.
        return true;
    }
    if (loadedChildren.has(container.id)) {
        return (childIds.get(container.id)?.length ?? 0) > 0;
    }
    return container.hasChildren;
}

/**
 * Where the next page of a parent's children starts, for the parents that have one. Its presence is
 * the answer to "is there more of this level", which the sidebar draws as a line at the end of it.
 */
export const nextChildCursor = reactive(new Map<string, string>());
/** How many pages of each parent have been taken, so a refresh restores what was there. */
export const childPages = new Map<string, number>();

// --- internals --------------------------------------------------------------------------------------

/** Rows for ids, **in the order they were given** — the roots' order is not `compareSiblings`. */
export function resolve(ids: readonly string[]): Container[] {
    const items: Container[] = [];
    for (const id of ids) {
        const container = containersById.get(id);
        if (container) {
            items.push(container);
        }
    }
    return items;
}

/**
 * Whether `row` is an **older revision** of a row this window already holds, and so must not replace it.
 *
 * Rows reach a window by several roads at once — the live push, a catch-up page, a listing, a write's
 * answer — and nothing orders them against each other: a catch-up page read before a change can be
 * delivered after that change's live frame, and applying rows as they came put the older one back
 * (2026-12-14). `rev` says which is newer. Only a strictly lower one is refused: the same revision may
 * still bring a newer `permission` or `hasChildren`, which do not move it. When either side has no
 * `rev` (an older server, a row from the change feed's first copy), the row applies as it always did.
 */
export function olderThanHeld(row: Container): boolean {
    const held = containersById.get(row.id)?.rev;
    return held !== undefined && row.rev !== undefined && row.rev < held;
}

/**
 * Writes a container into the cache. `hasChildren` is only ever populated by the children listing, so a
 * fetch that does not know about it must not clear what we already learned. An older revision of a row
 * already held is ignored ({@link olderThanHeld}).
 */
export function cache(container: Container): void {
    if (olderThanHeld(container)) {
        return;
    }
    /**
     * A soft-deleted container is **not** part of this user's tree, however it was fetched. The server
     * keeps such a row readable on purpose (restore, exports), and a mirror deletes containers on its
     * own schedule — so every path that refetches one must drop it rather than put it back.
     */
    if (container.deletedAt) {
        if (containersById.has(container.id)) {
            forget(container.id);
        }
        return;
    }
    const existing = containersById.get(container.id);
    if (existing && existing.title !== container.title) {
        // Announced from here rather than from `rename` so that a rename in another tab reaches plugins
        // on the same code path.
        shellEvents.emit("container.renamed", { containerId: container.id, title: container.title });
    }
    if (existing?.hasChildren && !container.hasChildren && !loadedChildren.has(container.id)) {
        containersById.set(container.id, { ...container, hasChildren: true });
        return;
    }
    containersById.set(container.id, container);
}

/**
 * Notes that a container has something in it, without fetching what. The chevron is the only thing that
 * changes — a document that grew a section should offer to be opened, not open itself.
 */
export function markHasChildren(id: string): void {
    // Whatever the server was going to be asked, or is about to answer, about this one is older than
    // the child that has just arrived.
    toAskWhetherEmpty.delete(id);
    askedWhetherEmpty.delete(id);
    const container = containersById.get(id);
    if (container && !container.hasChildren) {
        containersById.set(id, { ...container, hasChildren: true });
    }
}

/** Parents to ask about on the next tick, and parents whose answer is on its way. */
export const toAskWhetherEmpty = new Set<string>();
/** The second half of the pair above: parents whose answer is on its way. */
export const askedWhetherEmpty = new Set<string>();

/**
 * Something left this container, and this window cannot see whether it was the last thing in it.
 *
 * A row whose level has not been loaded draws its chevron from its own `hasChildren`, and until this
 * nothing could take one away: a pushed child sets it ({@link markHasChildren}), {@link cache} refuses
 * to clear it because a create answers `false` whatever is under it, and a live change pushes only the
 * container it is about — the picture that moved, never the heading it left. So a section whose one
 * picture was moved to another heading went on offering to open onto nothing until a reload.
 * Reported 2026-09-21.
 *
 * The window knows exactly when the question arises and the server knows the answer, so it is asked
 * then and only then: a parent the reader has not opened, that says it has something in it, losing a
 * child. One request for every parent that lost one in the same tick. A parent whose level *is*
 * loaded needs none of this — its listing is the truth, and it has already been updated.
 */
export function doubtChildren(id: string): void {
    const container = containersById.get(id);
    if (!container?.hasChildren || loadedChildren.has(id)) {
        return;
    }
    if (toAskWhetherEmpty.size === 0) {
        queueMicrotask(() => void askWhetherEmpty());
    }
    toAskWhetherEmpty.add(id);
}

async function askWhetherEmpty(): Promise<void> {
    const ids = [...toAskWhetherEmpty];
    toAskWhetherEmpty.clear();
    for (const id of ids) {
        askedWhetherEmpty.add(id);
    }
    let answer: Map<string, Container>;
    try {
        // Not copy-first: the copy is exactly what may not know yet, and a window that cannot reach
        // the server is better off keeping a chevron than guessing one away.
        answer = await api.getContainers(ids);
    } catch (error) {
        logger.debug("could not ask whether containers still hold anything", ids, error);
        for (const id of ids) {
            askedWhetherEmpty.delete(id);
        }
        return;
    }
    for (const id of ids) {
        // Gone from the set means a child arrived while the question was out: that answer is older
        // than what this window has since been told.
        if (!askedWhetherEmpty.delete(id)) {
            continue;
        }
        const current = containersById.get(id);
        const fresh = answer.get(id);
        if (!current || !fresh || loadedChildren.has(id) || current.hasChildren === fresh.hasChildren) {
            continue;
        }
        // Past `cache` on purpose: its guard is against answers that do not know, and this one was
        // asked for exactly this.
        containersById.set(id, { ...current, hasChildren: fresh.hasChildren });
    }
}

/**
 * Takes a container out of the tree this window is drawing, without deleting anything.
 *
 * Giving up a share (`state/sharing.ts`) and a plugin's delete: the row is gone for this account the
 * moment the platform says so, and the frame that would otherwise tell us is not guaranteed to arrive.
 */
export function dropContainer(id: string): void {
    if (containersById.has(id)) {
        forget(id);
    }
}

/** Drops a container and everything beneath it, and unlinks it from its parent. */
export function forget(id: string): void {
    const container = containersById.get(id);
    const parentId = container?.parentId ?? null;
    if (parentId) {
        const siblings = childIds.get(parentId);
        if (siblings) {
            childIds.set(
                parentId,
                siblings.filter((siblingId) => siblingId !== id)
            );
        }
        // The same question as a move out: a picture a page stopped holding goes to the trash (ADR
        // 0011), and the heading it was under is as empty as if it had been moved.
        doubtChildren(parentId);
    } else {
        rootIds.value = rootIds.value.filter((rootId) => rootId !== id);
    }

    const stack = [id];
    while (stack.length > 0) {
        const current = stack.pop()!;
        stack.push(...(childIds.get(current) ?? []));
        childIds.delete(current);
        expanded.delete(current);
        loadedChildren.delete(current);
        loadingChildren.delete(current);
        nextChildCursor.delete(current);
        childPages.delete(current);
        containersById.delete(current);
        // "Gone from this user's tree" — a revoked grant looks the same to a plugin as a deletion.
        shellEvents.emit("container.deleted", { containerId: current });
        if (selectedId.value === current) {
            selectedId.value = undefined;
        }
    }
}
