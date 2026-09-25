import { bootMark } from "@/lib/boot-timeline";
import { api, currentUser } from "@/state/auth";
import { ApiRequestError, answeredFromCopy } from "@/lib/api";
import { connection } from "@/lib/connection";
import { copyFirst, forgetWhatTheServerAnswered, letGoOfAnswersAbout, letGoOfHeldAnswers } from "@/lib/copy-first";
import { describeFailure } from "@/lib/offline";
import { logger } from "@/lib/logger";
import { shellEvents } from "@/lib/shell-events";
import { record, type Reversible } from "@/state/undo";
import { compareSiblings, wouldCreateCycle } from "@note/container-model";
import type { ChildrenSort, Container, ContainerPage, LabelColor, SortDirection, SyncContainers } from "@note/protocol";
import {
    computed,
    getCurrentScope,
    onScopeDispose,
    reactive,
    ref,
    toValue,
    watch,
    type ComputedRef,
    type MaybeRefOrGetter,
    type Ref
} from "vue";
import { toast } from "vue-sonner";

/**
 * The container tree, as a module-scope singleton in the same style as `state/auth.ts`: plain refs,
 * no store framework. There is exactly one tree per tab and every consumer — sidebar, breadcrumbs,
 * the pane layout — wants the same cache, so instances would only add ceremony.
 *
 * **Loaded on demand** (Note.md §6.2, ADR 0170). The roots and the top level are listed when the
 * sidebar mounts; every other level is listed when somebody opens it, and a container reached by id is
 * fetched when somebody asks for it. ADR 0141 replaced this with a copy of everything the account can
 * read, which on a real account was 22,000 rows — mostly chat messages and mails nobody had opened —
 * downloaded on every load to draw a sidebar of seven folders. It is undone here.
 *
 * The cache is flat (`containersById` plus a parent → ordered ids index) rather than a nested tree,
 * because a nested structure would make "patch the container the server just told me changed" a
 * search instead of a lookup.
 */

/** Every container we have seen, whether or not it is currently visible. */
export const containersById = reactive(new Map<string, Container>());

/** parentId → child ids in tree order. Only present for parents whose children were fetched. */
const childIds = reactive(new Map<string, string[]>());

/** Containers with no parent, as `GET /api/containers/roots` listed them: this account's own first. */
const rootIds = ref<string[]>([]);

/** Ids the user has opened in the sidebar. */
export const expanded = reactive(new Set<string>());

/** Parents with a children request in flight. */
export const loadingChildren = reactive(new Set<string>());

/** Parents whose children have been fetched at least once; the guard that keeps loading lazy. */
const loadedChildren = reactive(new Set<string>());

/** Whether a level's listing is on its way, so an open level draws "loading" rather than "empty". */
export function levelPending(id: string): boolean {
    return loadingChildren.has(id);
}

const selectedId = ref<string | undefined>(undefined);
const rootsLoading = ref(false);
const rootsLoaded = ref(false);

export const selectedContainerId = computed(() => selectedId.value);

export const roots: ComputedRef<Container[]> = computed(() => resolve(rootIds.value));

/**
 * The user's own root (Note.md §3.2: "one private root per user plus shared roots").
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

/**
 * Where a row is drawn. Two rows naming one container in two sections are two rows.
 *
 * The sidebar has three trees (§6.2): the tree itself, the favourites above it and what other people
 * have shared below. Being open is a property of the **row**, so a folder expanded in the favourites
 * must not open the same folder in the tree. The main tree's key is the bare id; the other two carry a
 * prefix.
 */
export type TreeScope = "tree" | "favourites" | "shared";

export function rowKey(scope: TreeScope, id: string): string {
    return scope === "tree" ? id : `${scope}:${id}`;
}

/**
 * Puts containers into the cache that no listing of this account's own would ever return.
 *
 * Exactly one caller: the Shared section (`state/sharing.ts`), whose rows live in somebody else's
 * tree. Everything else arrives through a listing or a fetch, which cache themselves.
 */
export function adopt(items: readonly Container[]): void {
    for (const item of items) {
        cache(item);
    }
}

/** The loaded children of a container, in tree order. Empty until it has been expanded once. */
export function childrenOf(id: string): Container[] {
    return resolve(childIds.get(id) ?? []);
}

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
    let ahead = false;
    try {
        // A reconnect asks the server only: it is the moment the answer may have changed.
        let items = await api.listRoots({ copyFirst: !force });
        ahead = answeredFromCopy(items);
        if (ahead && !items.some((item) => item.ownerId === currentUser.value?.id)) {
            // A copy without this account's own root — a young one, or one holding somebody else's
            // rows — would draw an empty tree with nothing left to fill it. The server's roots it is.
            items = await api.listRoots();
            ahead = false;
        }
        adoptRoots(items);

        const home = items.find((item) => item.ownerId === currentUser.value?.id);
        if (home) {
            expanded.add(home.id);
            await loadChildren(home.id, force);
        }
    } catch (error) {
        report("Could not load the container tree", error);
    } finally {
        rootsLoading.value = false;
    }
    if (ahead) {
        void refreshRoots();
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
 * The server's roots, over the ones the desktop copy drew (ADR 0172). No spinner and no toast: the
 * tree is on screen, and a server too slow or too far away to answer leaves it there.
 */
async function refreshRoots(): Promise<void> {
    let items: Container[];
    try {
        items = await api.listRoots();
    } catch (error) {
        logger.debug("could not refresh the roots from the server", error);
        return;
    }
    adoptRoots(items);
    // The level under this account's root is what the sidebar draws; if the server names a root the copy
    // did not, nothing else would ever list it.
    const home = items.find((item) => item.ownerId === currentUser.value?.id);
    if (home && !loadedChildren.has(home.id)) {
        expanded.add(home.id);
        await loadChildren(home.id);
    }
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

/**
 * Where the next page of a parent's children starts, for the parents that have one. Its presence is
 * the answer to "is there more of this level", which the sidebar draws as a line at the end of it.
 */
const nextChildCursor = reactive(new Map<string, string>());
/** How many pages of each parent have been taken, so a refresh restores what was there. */
const childPages = new Map<string, number>();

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
 * Paging down to a particular row ({@link loadPathTo}) needs the other thing: opening a row starts its
 * listing with `void loadChildren(...)`, so by the time anybody wants to know whether the row is in
 * that level there is no promise left to await and the answer would be "no" for one more tick.
 */
const childrenInFlight = new Map<string, Promise<void>>();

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
function loadChildren(parentId: string, force = false): Promise<void> {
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
    let ahead = false;
    try {
        // Opening a level may be answered by the desktop copy first; a refresh asks the server only.
        const listed = await listPages(parentId, force ? pagesHeld(parentId) : 1, !force);
        ahead = listed.ahead;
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
        report("Could not load the contents of that container", error);
    } finally {
        loadingChildren.delete(parentId);
    }
    if (ahead) {
        void refreshLevel(parentId);
    }
}

/** How many pages of a level to take again, bounded so a server handing out cursors cannot spin the tab. */
function pagesHeld(parentId: string): number {
    return Math.min(50, Math.max(1, childPages.get(parentId) ?? 1));
}

/**
 * Up to `wanted` pages of a level. `ahead` only when every page came out of the desktop copy, because
 * a listing that is partly the server's is still partly the copy's.
 */
async function listPages(
    parentId: string,
    wanted: number,
    copyFirst: boolean
): Promise<{ items: Container[]; after: string | undefined; taken: number; ahead: boolean }> {
    const items: Container[] = [];
    let after: string | undefined;
    let ahead = copyFirst;
    let taken = 0;
    for (; taken < wanted; taken += 1) {
        const result = await api.listChildren(parentId, { limit: PAGE, after, ...(copyFirst && { copyFirst }) });
        ahead &&= answeredFromCopy(result);
        items.push(...result.items);
        after = result.nextCursor ?? undefined;
        if (!after) {
            taken += 1;
            break;
        }
    }
    return { items, after, taken, ahead };
}

/** Levels being asked of the server again behind an answer from the copy. */
const refreshingLevels = new Set<string>();

/**
 * The server's listing of a level the desktop copy has already drawn (ADR 0172).
 *
 * Every page the level holds, so a refresh never shortens a list under a reader. **No spinner**: the
 * level is on screen, and a spinner on a drawn level is the constant spinning this replaces. A server
 * that cannot be reached leaves the copy's listing where it is, silently — that is what the copy is
 * for. A refusal is still a refusal and takes the level away.
 */
async function refreshLevel(parentId: string): Promise<void> {
    if (refreshingLevels.has(parentId) || loadingChildren.has(parentId)) {
        return;
    }
    refreshingLevels.add(parentId);
    try {
        const listed = await listPages(parentId, pagesHeld(parentId), false);
        if (loadingChildren.has(parentId)) {
            // A reconnect's own listing started meanwhile and will land after this one.
            return;
        }
        childPages.set(parentId, listed.taken);
        rememberCursor(parentId, listed.after);
        adoptChildren(parentId, listed.items);
    } catch (error) {
        if (error instanceof ApiRequestError && (error.status === 403 || error.status === 404)) {
            forget(parentId);
            return;
        }
        logger.debug("could not refresh a level from the server", parentId, error);
    } finally {
        refreshingLevels.delete(parentId);
    }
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
    let ahead = false;
    try {
        const result = await api.listChildren(parentId, { limit: PAGE, after, copyFirst: true });
        ahead = answeredFromCopy(result);
        rememberCursor(parentId, result.nextCursor ?? undefined);
        childPages.set(parentId, (childPages.get(parentId) ?? 1) + 1);
        appendChildren(parentId, result.items);
    } catch (error) {
        report("Could not load the rest of that container", error);
    } finally {
        loadingChildren.delete(parentId);
    }
    if (ahead) {
        // The whole level, this page included, so a row the copy still had and the server does not goes.
        void refreshLevel(parentId);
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
 * **`onUpdate` is what buys the copy** (ADR 0173). Given one, a desktop window answers this out of its
 * own rows at once and calls back with the server's page when it differs — which is the difference
 * between a RocketChat rail that draws and one that waits out twelve round trips on a bad connection.
 * Without one this is the plain request it has always been, because a caller that cannot take a second
 * answer must not be handed a first one that may be behind.
 */
export async function listChildrenPage(
    parentId: string,
    options: {
        after?: string | undefined;
        limit?: number | undefined;
        query?: string | undefined;
        sort?: ChildrenSort | undefined;
        dir?: SortDirection | undefined;
        type?: string | undefined;
        onUpdate?: ((page: ContainerPage) => void) | undefined;
    } = {}
): Promise<ContainerPage> {
    const { onUpdate, ...ask } = options;
    const limit = ask.limit ?? PAGE;
    const keep = (page: ContainerPage): ContainerPage => {
        for (const item of page.items) {
            cache(item);
        }
        return page;
    };
    return copyFirst<ContainerPage>({
        /*
         * **The level, and not the page of it.**
         *
         * A caller that pages walks with a cursor, and a cursor is the last row of the page before it
         * — so the copy's second page and the server's second page are different questions whenever
         * they disagree about the first. Keyed per page, a view that re-read on an update would be
         * answered from the copy again from page two on, differ again, and re-read again: bounded by
         * the page count, and one whole re-listing per page of it. Keyed by the level, the server
         * answering about any page of it is the server answering about the level, so the walk that
         * follows an update is the server's from its first page.
         */
        key: `children:${parentId}:${limit}:${ask.query ?? ""}:${ask.sort ?? ""}:${ask.dir ?? ""}:${ask.type ?? ""}`,
        // The page, which is what an answer is held under (`copy-first.ts`): the key is the level's.
        question: `children:${parentId}:${limit}:${ask.query ?? ""}:${ask.sort ?? ""}:${ask.dir ?? ""}:${ask.type ?? ""}:${ask.after ?? ""}`,
        ask: async (copyFirstRead) => {
            const page = await api.listChildren(parentId, { ...ask, limit, copyFirst: copyFirstRead });
            return { value: keep(page), fromCopy: answeredFromCopy(page) };
        },
        onUpdate,
        same: samePage
    });
}

/**
 * Whether a level's page says what the other one says.
 *
 * Ids, order and cursor, plus `updatedAt` — a page whose rows have the same ids in the same order is
 * still a different page when one of them has been renamed. Anything past that (a colour, a config) is
 * carried by `updatedAt` too, because the server stamps it on every write.
 */
function samePage(left: ContainerPage, right: ContainerPage): boolean {
    return (
        left.nextCursor === right.nextCursor &&
        left.items.length === right.items.length &&
        left.items.every((item, at) => item.id === right.items[at]?.id && item.updatedAt === right.items[at]?.updatedAt)
    );
}

// --- interaction ------------------------------------------------------------------------------------

/**
 * Opens or shuts one **row**, and loads the children of whatever that row is showing.
 *
 * The two are the same id everywhere except a link (§2.3), where they are deliberately not: a link is a
 * second row naming a container that lives somewhere else, so it is open or shut on its own, while the
 * children under it are still the target's, loaded once and shared.
 */
export function toggleExpanded(id: string, childrenOfId: string = id): void {
    if (expanded.has(id)) {
        expanded.delete(id);
        return;
    }
    expanded.add(id);
    void loadChildren(childrenOfId);
}

export function select(id: string): void {
    selectedId.value = id;
}

/**
 * Puts a container in front of the user *in the tree*: selects it, and opens every ancestor between it
 * and the top level so the row is actually on screen.
 *
 * Only ancestors already in the cache can be walked — `loadAncestors` is what fetches the chain, and
 * `auto-reveal.ts` calls it first. The walk stops where the cache does, which is also the top of a
 * share: the parent of something shared out of somebody else's tree is a folder this account may not
 * read, and following it was a 404 and a toast every time a shared document was opened.
 */
export function reveal(id: string, options: { expand?: boolean } = {}): void {
    select(id);
    const container = containersById.get(id);
    if (options.expand === true && container && isExpandable(container)) {
        openEverywhere(id);
    }
    const ancestors: string[] = [];
    let current = containersById.get(id)?.parentId ?? null;
    while (current && containersById.has(current) && !ancestors.includes(current)) {
        ancestors.push(current);
        current = containersById.get(current)?.parentId ?? null;
    }
    // Top down, so each level's children are already being fetched when the next one is opened.
    for (const ancestor of ancestors.reverse()) {
        openEverywhere(ancestor);
    }
}

/**
 * Opens a row in every tree it might be drawn in: its own, or the Shared section when it lives under
 * something somebody else shared. Nothing here knows which, so both keys are opened. The favourites are
 * deliberately not among them — switching tabs is not a reason to unfold somebody's shortcuts.
 */
function openEverywhere(id: string): void {
    for (const scope of ["tree", "shared"] as const) {
        const key = rowKey(scope, id);
        if (!expanded.has(key)) {
            toggleExpanded(key, id);
        }
    }
}

/**
 * Fills in the levels between the top and `id` until each one actually holds the next, so that a row
 * a long way down a large folder is **drawn** rather than merely revealed.
 *
 * A level arrives one page at a time (see {@link loadMoreChildren}) and the sidebar asks for the page
 * after the one it is showing when a reader scrolls near the end of it. Nobody scrolls on the way to a
 * reveal. So switching to a tab whose container is the six hundredth thing in its folder opened every
 * level correctly, drew the "more" line exactly where the row should have been, and then waited out
 * its attempts on an element that was never going to appear — which reads as "it expands the folder
 * and highlights nothing". This is the scrolling a reader would have done, done up front.
 *
 * Bounded three ways, because paging towards a row the server never returns must not become a loop: a
 * level stops as soon as it holds the child, a page that leaves the cursor where it was ends the walk
 * rather than being asked for again, and {@link PAGES_TO_REACH_A_ROW} caps the rest.
 *
 * It is not part of {@link reveal}, which is synchronous and is what the tree itself calls. Reaching a
 * row is a walk with requests in it; opening the levels above one is not.
 */
export async function loadPathTo(id: string): Promise<void> {
    for (const [parentId, childId] of pathTo(id)) {
        await pageUntilListed(parentId, childId);
    }
}

/** How far a reveal will page into one level before it gives up and leaves the reader where they are. */
const PAGES_TO_REACH_A_ROW = 20;

/**
 * The (parent, child) steps from the top of what the cache knows down to `id`, top first — the same
 * walk {@link reveal} makes to open them, which is why it stops in the same place.
 */
function pathTo(id: string): [string, string][] {
    const steps: [string, string][] = [];
    const seen = new Set<string>([id]);
    let child = id;
    let parent = containersById.get(id)?.parentId ?? null;
    while (parent && containersById.has(parent) && !seen.has(parent)) {
        steps.push([parent, child]);
        seen.add(parent);
        child = parent;
        parent = containersById.get(parent)?.parentId ?? null;
    }
    return steps.reverse();
}

async function pageUntilListed(parentId: string, childId: string): Promise<void> {
    for (let page = 0; page < PAGES_TO_REACH_A_ROW; page += 1) {
        // Whatever `reveal` set going a moment ago, before asking whether the level holds the row: the
        // first page of a level being opened right now is the commonest answer to that question.
        await childrenInFlight.get(parentId);
        if (childIds.get(parentId)?.includes(childId)) {
            return;
        }
        const cursor = nextChildCursor.get(parentId);
        if (!cursor) {
            // The level is complete and the row is not in it. It was deleted, moved, or belongs to a
            // listing this account cannot see; either way there is nothing further to fetch.
            return;
        }
        await loadMoreChildren(parentId);
        if (nextChildCursor.get(parentId) === cursor) {
            // The page did not land — a refusal, a dropped connection. Asking again is the same request.
            return;
        }
    }
}

/**
 * Returns a container, fetching it if the tree has not reached it yet. Plugins and capability calls
 * name containers the sidebar may never have listed, and a 403 or 404 from here is how the server's
 * ACL answers "you may not touch that" — it is not caught, on purpose.
 */
export async function ensureContainer(id: string): Promise<Container> {
    const known = containersById.get(id);
    if (known) {
        return known;
    }
    const fetched = await api.getContainer(id, { copyFirst: true });
    // A deleted row is **readable** on purpose (see `cache`), and it is not a container anybody can be
    // handed: `cache` refuses to store it, so returning it would produce callers holding something the
    // rest of the shell denies all knowledge of.
    if (fetched.deletedAt) {
        throw new Error("That container has been deleted");
    }
    cache(fetched);
    if (answeredFromCopy(fetched)) {
        void refreshRows([id]);
    }
    return fetched;
}

/** Ids being asked of the server again behind an answer from the copy. */
const refreshingRows = new Set<string>();

/**
 * The server's rows for containers the desktop copy answered for (ADR 0172), in one batch.
 *
 * An id the server leaves out is not this reader's any more, and is taken away exactly as a reconnect
 * takes it away ({@link refreshAll}). A request that fails changes nothing: the copy's row stays.
 */
async function refreshRows(ids: readonly string[]): Promise<void> {
    const asking = ids.filter((id) => !refreshingRows.has(id));
    if (asking.length === 0) {
        return;
    }
    for (const id of asking) {
        refreshingRows.add(id);
    }
    try {
        const found = await api.getContainers(asking);
        for (const id of asking) {
            const container = found.get(id);
            if (container && !container.deletedAt) {
                cache(container);
            } else if (containersById.has(id)) {
                forget(id);
            }
        }
    } catch (error) {
        logger.debug("could not refresh containers from the server", error);
    } finally {
        for (const id of asking) {
            refreshingRows.delete(id);
        }
    }
}

/**
 * A container, or nothing — **asked in a way that does not raise a 404**.
 *
 * The platform answers "you may not read this" and "this does not exist" identically and with a 404,
 * on purpose, and every ordinary `GET` for a container that turns out not to be ours is a red line in
 * the console. The walk up from something shared, an embed of a page not shared with the reader, and a
 * tab opening either are ordinary states, so they ask the **batch** route (ADR 0059), where "not yours"
 * is an id missing from a map.
 */
export async function findContainer(id: string): Promise<Container | undefined> {
    const known = containersById.get(id);
    if (known) {
        return known;
    }
    return (await lookUp(id)).row;
}

/**
 * The same lookup, keeping the one answer {@link findContainer} throws away: a container that **is
 * there and is in the trash**.
 *
 * Those are not the same thing and only one of them is a refusal. The platform answers "not yours"
 * and "no such thing" identically and with nothing (ADR 0059), and a caller that cannot tell them
 * from "in the trash" has to say the vaguest of the three about all of them — which is how an embed
 * came to say *"This is not shared with you"* about a picture in the reader's own trash, for the
 * half second between an undo putting the text back and the settle restoring the container.
 *
 * Knowing it is safe here and nowhere else: the row only reaches this window if the reader may read
 * it, so there is nothing to disclose by saying what it says. A container this reader may not see is
 * still simply absent.
 */
async function lookUp(id: string): Promise<{ row?: Container; trashed: boolean }> {
    let found: Container | undefined;
    let ahead = false;
    try {
        const answer = await api.getContainers([id], { copyFirst: true });
        ahead = answeredFromCopy(answer);
        found = answer.get(id);
    } catch {
        // The desktop copy keys stored answers by URL, and a batch URL naming this id beside others is
        // one it has never seen; the single-container route is what a copied container answers to.
        try {
            found = await api.getContainer(id);
        } catch (error) {
            logger.debug("could not look up a container", id, error);
            return { trashed: false };
        }
    }
    if (!found) {
        return { trashed: false };
    }
    if (found.deletedAt) {
        // Deliberately not cached: the store holds what a reader can be shown, and the trash is not
        // that. This is an answer about the lookup, not a row to draw.
        return { trashed: true };
    }
    cache(found);
    if (ahead) {
        void refreshRows([id]);
    }
    return { row: found, trashed: false };
}

/** Whether an error is the platform refusing a container, as opposed to failing to answer. */
function isRefusal(error: unknown): boolean {
    return error instanceof ApiRequestError
        ? error.status === 404 || error.status === 403
        : error instanceof Error && /deleted/.test(error.message);
}

/**
 * Whether an embed has anything to draw: `true`, `false` — or it throws, when nobody could say.
 *
 * Read by hosts that *act* on "unavailable" — an invitation falls back to its `.ics`, an event card
 * closes itself — so it may only be said of a container that is really not there for this reader. A
 * network failure or a 500 is not an answer and is let through.
 */
export async function containerAvailable(id: string): Promise<boolean> {
    if (containersById.has(id)) {
        return true;
    }
    let found: Container | undefined;
    let ahead = false;
    try {
        const answer = await api.getContainers([id], { copyFirst: true });
        ahead = answeredFromCopy(answer);
        found = answer.get(id);
    } catch {
        try {
            found = await ensureContainer(id);
        } catch (error) {
            if (isRefusal(error)) {
                return false;
            }
            throw error;
        }
    }
    if (!found || found.deletedAt) {
        return false;
    }
    cache(found);
    if (ahead) {
        void refreshRows([id]);
    }
    return true;
}

/** Whether a container is one this reader has: still being decided, yes, or no. */
/**
 * What a lookup for a container on screen can answer.
 *
 * `trashed` is separate from `absent` because only one of them is about permission: see
 * {@link lookUp}. What a caller should *draw* for it differs — a tab opened on one says it has been
 * deleted, an embed of one waits, because the commonest reason a page still names a container in the
 * trash is that it is on its way back out of it.
 */
export type ContainerPresence = "loading" | "present" | "trashed" | "absent";

/**
 * Ids something on screen is waiting to see, with how many things are waiting.
 *
 * The push normally drops a row this window has never heard of whose level nobody has opened. A row
 * somebody is *drawing a placeholder for* is the exception: `/table` in a document creates a container
 * and writes its embed in one keystroke, and in a second window the text can arrive before the row,
 * so the card asks, is told "not there", and has to be able to change its mind when the row lands.
 */
const awaited = new Map<string, number>();

function awaitRow(id: string): void {
    awaited.set(id, (awaited.get(id) ?? 0) + 1);
}

function releaseRow(id: string): void {
    const count = (awaited.get(id) ?? 0) - 1;
    if (count > 0) {
        awaited.set(id, count);
    } else {
        awaited.delete(id);
    }
}

/**
 * {@link findContainer}'s answer, kept live for as long as something is drawing it.
 *
 * Asked once per id, and then left to the map: present the moment the row lands (whether this lookup
 * or a pushed frame put it there), absent when the lookup finds nothing, and back to absent if the
 * container is deleted while on screen.
 *
 * **Call it in `setup()`**, like any composable: the watcher belongs to the calling component's scope.
 */
export function containerPresence(id: MaybeRefOrGetter<string>): Readonly<Ref<ContainerPresence>> {
    const presence = ref<ContainerPresence>("loading");
    let asked: string | undefined;
    /** What the lookup said, once it has said anything: `absent` or `trashed`. */
    let answered: ContainerPresence | undefined;

    watch(
        [() => toValue(id), () => containersById.get(toValue(id))],
        ([target, row]) => {
            if (row) {
                presence.value = "present";
                return;
            }
            if (asked === target) {
                if (answered) {
                    presence.value = answered;
                }
                return;
            }
            if (asked !== undefined) {
                releaseRow(asked);
            }
            asked = target;
            answered = undefined;
            awaitRow(target);
            presence.value = "loading";
            void lookUp(target).then((found) => {
                if (asked !== target) {
                    return;
                }
                answered = found.trashed ? "trashed" : "absent";
                if (!found.row && !containersById.has(target)) {
                    presence.value = answered;
                }
            });
        },
        { immediate: true }
    );
    if (getCurrentScope()) {
        onScopeDispose(() => {
            if (asked !== undefined) {
                releaseRow(asked);
            }
        });
    }

    return presence;
}

/**
 * The same question about many containers: the store first, then **one** batch for whatever is left.
 *
 * The lookup covers the whole set before anything is fetched, so a set of thirty is one request when
 * the cache is cold rather than thirty (ADR 0059). An id the reader may not see is missing from the
 * answer. A failed request throws: a plugin takes an id left out as "not yours", and a network that
 * dropped has not said that about anything.
 */
export async function findContainers(ids: readonly string[]): Promise<Map<string, Container>> {
    const answer = new Map<string, Container>();
    const missing: string[] = [];
    for (const id of ids) {
        const known = containersById.get(id);
        if (known) {
            answer.set(id, known);
        } else {
            missing.push(id);
        }
    }
    if (missing.length > 0) {
        let fetched = await api.getContainers(missing, { copyFirst: true });
        const ahead = answeredFromCopy(fetched);
        if (ahead && missing.some((id) => !fetched.has(id))) {
            // The copy's silence about an id is not the server's: a plugin takes a missing id as "not
            // yours", so a partial early answer waits for the server's whole one.
            fetched = await api.getContainers(missing);
        } else if (ahead) {
            void refreshRows(missing);
        }
        for (const [id, container] of fetched) {
            if (!container.deletedAt) {
                cache(container);
                answer.set(id, container);
            }
        }
    }
    return answer;
}

/**
 * Where a container sits, from the root down to its parent.
 *
 * A request per level at most once per ancestor for the whole tab: each fetch lands in
 * `containersById`, so the second embed from the same folder resolves without the network. Stops on
 * the first ancestor it may not read rather than failing — "… / Handover" is a better answer than none,
 * and never names a folder the reader has no access to.
 */
export async function loadAncestors(id: string, limit = 8): Promise<Container[]> {
    const chain: Container[] = [];
    const seen = new Set<string>([id]);
    let next = containersById.get(id)?.parentId ?? null;
    while (next && chain.length < limit && !seen.has(next) && !outOfReach.has(next)) {
        seen.add(next);
        const parent = await findContainer(next);
        if (!parent) {
            // Remembered, not merely given up on: the parent of a shared folder is the sharer's own
            // root, and without this every switch to a tab inside a share asked about it again.
            outOfReach.add(next);
            break;
        }
        chain.unshift(parent);
        next = parent.parentId;
    }
    return chain;
}

/**
 * Ancestors this account turned out not to be able to read — the container a share hangs under.
 * Cleared whenever the roots are reloaded, which is sign-in and every reconnect.
 */
const outOfReach = new Set<string>();

/**
 * Creation is server-confirmed rather than optimistic: the id, the sort key and the resolved icon all
 * come from the server. Returns the new container so the caller can start an inline rename on it.
 */
export async function create(parentId: string, type: string, title: string): Promise<Container | undefined> {
    try {
        const created = await api.createContainer({ parentId, type, title });
        expanded.add(parentId);
        await place(created);
        record(wasCreated(created, () => create(parentId, type, title)));
        return created;
    } catch (error) {
        report("Could not create that container", error);
        return undefined;
    }
}

/**
 * Creates a container that had to be **configured** first — a mail account, a chat server (ADR 0010).
 * Credentials among the answers are split out and encrypted by the server.
 */
export async function createConfigured(
    parentId: string,
    type: string,
    title: string,
    config: Record<string, unknown>
): Promise<Container | undefined> {
    try {
        const created = await api.createContainer({ parentId, type, title, config });
        expanded.add(parentId);
        await place(created);
        return created;
    } catch (error) {
        report("Could not create that container", error);
        return undefined;
    }
}

/** Rewrites a configured container's answers — the same split happens on the way in. */
export async function reconfigure(
    id: string,
    title: string,
    config: Record<string, unknown>
): Promise<Container | undefined> {
    try {
        const updated = await api.updateContainer(id, { title, config });
        cache(updated);
        return updated;
    } catch (error) {
        report("Could not save that configuration", error);
        return undefined;
    }
}

/**
 * Duplicates a container into another one — what pasting something that was copied does. Shallow: see
 * the server's `ContainerService.copy`.
 */
export async function copy(id: string, parentId: string, index?: number): Promise<Container | undefined> {
    try {
        const created = await api.copyContainer(id, index === undefined ? { parentId } : { parentId, index });
        expanded.add(parentId);
        await place(created);
        record(wasCreated(created, () => copy(id, parentId, index)));
        return created;
    } catch (error) {
        report("Could not copy that container", error);
        return undefined;
    }
}

/**
 * Puts a **link** to a container somewhere else in the tree (§2.3). Created and then moved, in two
 * calls, because creation appends and a link dropped between two rows belongs where it was dropped.
 */
export async function link(targetId: string, parentId: string, index?: number): Promise<Container | undefined> {
    try {
        let created = await api.createContainer({ parentId, type: "link", title: "", linkTo: targetId });
        if (index !== undefined) {
            created = await api.moveContainer(created.id, { parentId, index });
        }
        expanded.add(parentId);
        await place(created);
        record(wasCreated(created, () => link(targetId, parentId, index)));
        return created;
    } catch (error) {
        report("Could not link that container", error);
        return undefined;
    }
}

/** Icon and colour, optimistically, for the same reason a rename is. */
export async function setAppearance(
    id: string,
    patch: { icon?: string | null; color?: LabelColor | null }
): Promise<boolean> {
    const existing = containersById.get(id);
    if (!existing || Object.keys(patch).length === 0) {
        return false;
    }
    const before = {
        ...("icon" in patch && { icon: existing.icon }),
        ...("color" in patch && { color: existing.color })
    };
    containersById.set(id, { ...existing, ...patch });
    try {
        cache(await api.updateContainer(id, patch));
        record(wasAppearance(id, existing.title, before, patch));
        return true;
    } catch (error) {
        containersById.set(id, existing);
        report("Could not change that appearance", error);
        return false;
    }
}

/** Renaming is optimistic: it cannot fail structurally, and the row must not lag the keystroke. */
export async function rename(id: string, title: string): Promise<boolean> {
    const existing = containersById.get(id);
    if (!existing || existing.title === title) {
        return false;
    }
    containersById.set(id, { ...existing, title });
    try {
        cache(await api.updateContainer(id, { title }));
        record(wasRenamed(id, existing.title, title));
        return true;
    } catch (error) {
        containersById.set(id, existing);
        report("Could not rename that container", error);
        return false;
    }
}

/**
 * Moving is server-confirmed: the sort key is computed there, and the cycle check is authoritative
 * there. The local {@link wouldCreateCycle} check only exists so an impossible drop is never offered.
 */
export async function move(id: string, parentId: string, index?: number): Promise<boolean> {
    const container = containersById.get(id);
    if (!container) {
        return false;
    }
    if (wouldCreateCycle(id, parentId, containersById)) {
        toast.error("A container cannot be moved into itself");
        return false;
    }
    const previousParentId = container.parentId;
    const previousIndex = previousParentId === null ? undefined : indexIn(previousParentId, id);
    try {
        const moved = await api.moveContainer(id, index === undefined ? { parentId } : { parentId, index });
        expanded.add(parentId);
        await place(moved, previousParentId);
        if (previousParentId !== null && previousParentId !== parentId) {
            record(wasMoved(moved, previousParentId, previousIndex, indexIn(parentId, id)));
        }
        return true;
    } catch (error) {
        report("Could not move that container", error);
        return false;
    }
}

export async function remove(id: string): Promise<boolean> {
    const existing = containersById.get(id);
    try {
        await api.deleteContainer(id);
        forget(id);
        if (existing) {
            record(wasDeleted(existing));
        }
        return true;
    } catch (error) {
        report("Could not delete that container", error);
        return false;
    }
}

export async function restore(id: string): Promise<boolean> {
    try {
        const restored = await api.restoreContainer(id);
        await place(restored);
        record(wasRestored(restored));
        return true;
    } catch (error) {
        report("Could not restore that container", error);
        return false;
    }
}

// --- taking a gesture back ---------------------------------------------------------------------------

/*
 * **The inverse of a gesture is a call this window may already make, with data it already had.**
 *
 * Every entry below closes over what the helper above it read before it changed anything — the
 * previous parent and position, the previous title, the previous icon — and reverses it by calling
 * the same helper again. Nothing is recorded anywhere but in this tab's memory (`state/undo.ts`), and
 * the server is never told that undo exists.
 *
 * `changed()` is asked of **this window's own replica**, which the sync socket keeps current: if a
 * colleague moved the row in the meantime, the row here already says so, and the entry steps aside
 * with a sentence rather than overwriting their change with an old one.
 */

/** The two answers a structural entry gives about whether its next step still makes sense. */
function present(id: string): string | undefined {
    return containersById.has(id) ? undefined : "It is no longer in the tree";
}

function gone(id: string): string | undefined {
    return containersById.has(id) ? "It is back in the tree already" : undefined;
}

/** A title that can be put in a sentence. */
function named(row: { title: string }): string {
    return row.title.trim() === "" ? "Untitled" : row.title;
}

/** Where a container sits among the siblings this window has listed, or `undefined` if it has not. */
function indexIn(parentId: string, id: string): number | undefined {
    const index = childrenOf(parentId).findIndex((child) => child.id === id);
    return index < 0 ? undefined : index;
}

/**
 * A helper answering `false` reported its own failure and changed nothing, so the step did not
 * happen — and a step that did not happen must not be offered back the other way round.
 */
async function must(attempt: Promise<boolean>): Promise<void> {
    if (!(await attempt)) {
        throw new Error("the platform refused");
    }
}

function wasDeleted(row: Container): Reversible {
    return {
        label: `Deleted “${named(row)}”`,
        subject: row.id,
        changed: (action) => (action === "undo" ? gone(row.id) : present(row.id)),
        undo: () => must(restore(row.id)),
        redo: () => must(remove(row.id))
    };
}

function wasRestored(row: Container): Reversible {
    return {
        label: `Restored “${named(row)}”`,
        subject: row.id,
        changed: (action) => (action === "undo" ? present(row.id) : gone(row.id)),
        undo: () => must(remove(row.id)),
        redo: () => must(restore(row.id))
    };
}

/**
 * **Undoing a create sends it to the trash; it does not purge it.**
 *
 * The tidier answer would be to leave nothing behind — nobody meant to keep a folder they took back
 * a second later, and a trash entry for it is the small version of the complaint ADR 0202 exists to
 * answer. It is still the wrong answer here, because this window cannot know that the container is
 * empty: content lives in a CRDT it may never have opened, and "I typed a paragraph into it and then
 * pressed Ctrl-Z in the sidebar" must not be how somebody loses it. A week in the trash is
 * recoverable and a purge is not, and ADR 0202 is about what the *platform* made, where it knows.
 */
function wasCreated(row: Container, again: () => Promise<Container | undefined>): Reversible {
    // The id changes on a redo, because nothing can make a container under an id it used to have.
    // That is safe here and nowhere else: this container was made a moment ago and taken back, so
    // nothing had the chance to point at it.
    let current = row.id;
    return {
        label: `Created “${named(row)}”`,
        get subject() {
            return current;
        },
        changed: (action) => (action === "undo" ? present(current) : gone(current)),
        undo: () => must(remove(current)),
        async redo() {
            const made = await again();
            if (!made) {
                throw new Error("the platform refused");
            }
            current = made.id;
        }
    };
}

function wasRenamed(id: string, before: string, after: string): Reversible {
    return {
        label: `Renamed “${after}”`,
        subject: id,
        changed: (action) =>
            containersById.get(id)?.title === (action === "undo" ? after : before)
                ? undefined
                : "It has been renamed since",
        undo: () => must(rename(id, before)),
        redo: () => must(rename(id, after))
    };
}

type Appearance = { icon?: string | null; color?: LabelColor | null };

function wasAppearance(id: string, title: string, before: Appearance, after: Appearance): Reversible {
    const looksLike = (wanted: Appearance): boolean => {
        const row = containersById.get(id);
        return (
            row !== undefined &&
            (!("icon" in wanted) || row.icon === wanted.icon) &&
            (!("color" in wanted) || row.color === wanted.color)
        );
    };
    return {
        label: `Changed the appearance of “${named({ title })}”`,
        subject: id,
        changed: (action) =>
            looksLike(action === "undo" ? after : before) ? undefined : "Its appearance has been changed since",
        undo: () => must(setAppearance(id, before)),
        redo: () => must(setAppearance(id, after))
    };
}

function wasMoved(row: Container, from: string, fromIndex: number | undefined, toIndex?: number): Reversible {
    const to = row.parentId;
    return {
        label: `Moved “${named(row)}”`,
        subject: row.id,
        changed: (action) =>
            containersById.get(row.id)?.parentId === (action === "undo" ? to : from)
                ? undefined
                : "It has been moved since",
        undo: () => must(move(row.id, from, fromIndex)),
        redo: () => must(to === null ? Promise.resolve(false) : move(row.id, to, toIndex))
    };
}

// --- reconciliation ---------------------------------------------------------------------------------

/**
 * Puts a row this window has just been handed into the level it belongs to.
 *
 * The structural writes answer with the authoritative row, sort key and all, so the position it should
 * take is already known and re-listing the level would ask a question this window can answer. It is the
 * same {@link relink} the push uses. When the level has never been listed it is fetched — one page —
 * because these callers have just put something into a level they are about to show.
 */
async function place(row: Container, previousParentId: string | null = null): Promise<void> {
    const wasKnown = containersById.has(row.id);
    cache(row);
    if (!containersById.has(row.id)) {
        return;
    }
    relink(row, previousParentId, wasKnown);
    if (row.parentId !== null && !loadedChildren.has(row.parentId)) {
        await ensureChildren(row.parentId);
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
 * Applies a batch of pushed rows (ADR 0137).
 *
 * **What is dropped, and why that is not a gap.** The server sends a row to everyone who may read it,
 * which includes containers this window has never heard of and does not want in memory. So a row is
 * kept when this window already knows it, when its level is open, or when something on screen is
 * waiting for it ({@link awaited}); the rest is ignored. A level that is opened later is listed, and the
 * listing carries it.
 */
function applyPushed(batch: SyncContainers): void {
    for (const row of batch.rows) {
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
        // (ADR 0125). A window acts on the ids it holds and ignores the rest.
        if (containersById.has(id)) {
            forget(id);
        }
    }
    /*
     * Containers a move or a withdrawn share took out of what this account reads (ADR 0195).
     *
     * They still exist — in somebody else's tree, exactly as they were — so nothing else will ever
     * mention them to this window: the feed's `removed` is tombstones only, and a row this reader may
     * not read is simply no longer sent. Since ADR 0141 every read is answered from what is held, so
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
async function refreshAll(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) {
        return;
    }
    let found: Map<string, Container>;
    try {
        found = await api.getContainers(ids);
    } catch (error) {
        logger.warn("could not refresh the tree after reconnecting", error);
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
        // An answer held from before this change is behind it now (`copy-first.ts`).
        letGoOfAnswersAbout([...message.rows.flatMap((row) => [row.id, row.parentId ?? ""]), ...message.removed]);
    } else if (message.channel === "system" && message.type === "containerChanged") {
        letGoOfAnswersAbout([message.containerId, message.parentId ?? ""]);
    }
});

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
    if (state !== "open" || previous === "open") {
        return;
    }
    const reconnected = connectedOnce;
    // Whatever changed while the socket was down was never announced, so nothing held can be trusted.
    letGoOfHeldAnswers();
    connectedOnce = true;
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
         */
        const orphans = [...containersById.values()].filter(
            (container) => container.parentId && !loadedChildren.has(container.parentId)
        );
        await refreshAll(orphans.map((container) => container.id));
    })();
});

/**
 * Empties the tree. **A cache belongs to an account**: signing out and back in as somebody else must not
 * leave the first account's rows in a map the second one reads out of.
 *
 * Watched rather than called from `logout`, because `state/auth.ts` is upstream of this module.
 */
export function resetContainers(): void {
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
    forgetWhatTheServerAnswered();
}

watch(currentUser, (now, before) => {
    if (before && now?.id !== before.id) {
        resetContainers();
    }
});

// --- internals --------------------------------------------------------------------------------------

/** Rows for ids, **in the order they were given** — the roots' order is not `compareSiblings`. */
function resolve(ids: readonly string[]): Container[] {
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
 * Writes a container into the cache. `hasChildren` is only ever populated by the children listing, so a
 * fetch that does not know about it must not clear what we already learned.
 */
function cache(container: Container): void {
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
function markHasChildren(id: string): void {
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
const toAskWhetherEmpty = new Set<string>();
const askedWhetherEmpty = new Set<string>();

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
function doubtChildren(id: string): void {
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
function forget(id: string): void {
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
        // 0202), and the heading it was under is as empty as if it had been moved.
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

function report(message: string, error: unknown): void {
    logger.warn(message, error);
    // An offline failure gets the words the app wrote for it (`describeFailure`); everything else keeps
    // the platform's own message.
    const offline = describeFailure(error);
    if (offline) {
        toast.error(offline.headline, offline.detail ? { description: offline.detail } : undefined);
        return;
    }
    const detail = error instanceof ApiRequestError ? error.message : undefined;
    toast.error(message, detail ? { description: detail } : undefined);
}
