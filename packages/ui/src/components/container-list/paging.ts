import type { ChildrenSort, Container, SortDirection } from "@note/protocol";
import { computed, ref, shallowReactive, watch, type ComputedRef, type Ref } from "vue";

/** One page of a level, as the caller's own door to the platform answers it. */
export interface ChildPage {
    items: Container[];
    /** Where the next page starts, or `undefined` when this was the last one. */
    next: string | undefined;
}

/** A paged, searchable, sortable listing of one level, as {@link usePagedChildren} hands it out. */
export interface PagedChildren {
    /**
     * The rows to draw, with every link standing in for what it points at — see `resolveLinks`. The
     * `id` stays the link's own, so opening a row opens the row that was clicked.
     */
    items: ComputedRef<Container[]>;
    /**
     * Applies rows the server pushed, and returns the ones this listing could not place (ADR 0103).
     *
     * A row already on screen is corrected in place; one that is deleted, removed, or no longer
     * `belongs` leaves. A row that is new to the level is **returned rather than inserted**, because
     * where it belongs in a paged, sorted, possibly filtered listing is a question only the server's
     * own listing can answer. The caller reloads if it cares.
     */
    absorb: (
        batch: { rows: readonly Container[]; removed: readonly string[] },
        belongs: (row: Container) => boolean
    ) => Container[];
    /**
     * Asks again about the targets of the links on screen whose ids are among `ids`, in one batch with
     * whatever else is asked for in the next few milliseconds. Every other id is ignored, so a view
     * may hand it every change it hears of without checking first.
     *
     * For a view that hears of changes as nudges (`ctx.containers.onChanged`), which name the
     * *target* when the target changed — a rename, a move, a mail read elsewhere — and so never match
     * the link row, which kept its id. A target that comes back missing or in the trash is forgotten,
     * and the row is drawn as the link itself, the way the sidebar draws a link it cannot follow.
     * Settles once the answer is applied.
     */
    refreshTargets: (ids: readonly string[]) => Promise<void>;
    status: Ref<"loading" | "ready" | "failed">;
    /** The search box's text. Writing it reloads the level from the server, debounced. */
    query: Ref<string>;
    /**
     * Which order the level is asked for in, and which way round. Writing either reloads at once —
     * unlike {@link query} there is nothing to debounce, because it is a click rather than typing.
     */
    sort: Ref<ChildrenSort>;
    direction: Ref<SortDirection>;
    /** A page is in flight. */
    busy: Ref<boolean>;
    hasMore: Ref<boolean>;
    /** Takes the next page, if there is one. Safe to call repeatedly. */
    loadMore: () => Promise<void>;
    /** Takes every remaining page, one at a time. For a listing with no window to fill. */
    loadRest: () => Promise<void>;
    /**
     * Starts again from the first page, keeping however many pages were already on screen. The
     * targets of the links on those pages are asked for again too, not taken from what was known.
     */
    reload: () => Promise<void>;
    dispose: () => void;
}

/** What one page is asked for with: the caller's `fetchPage` takes exactly this. */
type PageRequest = {
    after?: string | undefined;
    query?: string | undefined;
    sort?: ChildrenSort | undefined;
    dir?: SortDirection | undefined;
};

/** The caller's options to {@link usePagedChildren}. */
type PagedChildrenOptions = {
    debounceMs?: number;
    onError?: (error: unknown) => void;
    /**
     * The containers behind a page's links, for drawing them as what they point at.
     *
     * A `link` is a second name for something that lives elsewhere, and the sidebar has
     * always drawn one as its target — `subject = target ?? container` — with a small chain badge
     * to say that is what it is. A listing that drew the link itself instead would fill a wiki
     * category, which is made of nothing but links, with four identical rows saying "link".
     *
     * Optional because a caller with no links to draw should not have to say so. Ids that come
     * back missing are ones this reader may not follow, and those rows keep the little they have.
     */
    resolveLinks?: (ids: readonly string[]) => Promise<Map<string, Container>>;
};

/** The refs and counters the page loader and the composable share. */
interface PagingState {
    readonly rows: Ref<Container[]>;
    readonly status: Ref<"loading" | "ready" | "failed">;
    readonly busy: Ref<boolean>;
    readonly cursor: Ref<string | undefined>;
    readonly hasMore: Ref<boolean>;
    /** How many pages are in hand, so a reload after a change restores what was on screen. */
    pagesTaken: number;
    /**
     * Which load is the current one. A slow first page for "bar" must not overwrite the rows for
     * "barn" typed while it was in flight — the answer arrives looking perfectly valid, and is for a
     * question nobody is asking any more.
     */
    generation: number;
    disposed: boolean;
    /** The pending reload for a query still being typed. */
    debounce?: ReturnType<typeof setTimeout>;
}

/**
 * Fetches the targets of the links in a page: every one when `fresh` — a load from the first page,
 * which is when what was known may have gone stale — and otherwise only those not already known.
 */
async function followLinks(
    page: readonly Container[],
    targets: Map<string, Container>,
    options: PagedChildrenOptions,
    fresh: boolean
): Promise<void> {
    const linked = [...linkedIds(page)];
    await resolveTargets(fresh ? linked : linked.filter((id) => !targets.has(id)), targets, options);
}

/** The ids the links among `rows` point at. */
function linkedIds(rows: readonly Container[]): Set<string> {
    return new Set(rows.map((row) => row.linkTo).filter((id): id is string => id !== null));
}

/**
 * Asks the caller's resolver about `ids` and records the answer: a target it returns is kept, and one
 * it leaves out — not this reader's any more, or gone — or returns in the trash is forgotten, so its
 * link row falls back to drawing the link itself. A failed request changes nothing.
 */
async function resolveTargets(
    ids: readonly string[],
    targets: Map<string, Container>,
    options: PagedChildrenOptions
): Promise<void> {
    if (!options.resolveLinks || ids.length === 0) {
        return;
    }
    try {
        const found = await options.resolveLinks(ids);
        for (const id of ids) {
            const target = found.get(id);
            if (target && !target.deletedAt) {
                targets.set(id, target);
            } else {
                targets.delete(id);
            }
        }
    } catch (error) {
        // A row drawn as a bare link is a worse row, not a broken one.
        options.onError?.(error);
    }
}

/**
 * Pushed rows applied to the link targets, where the batch names one a held link points at: a
 * renamed or moved target is taken as it now is, and one in the trash or removed is forgotten. No
 * request — the row is the answer (ADR 0103).
 */
function absorbTargets(
    held: readonly Container[],
    targets: Map<string, Container>,
    batch: { rows: readonly Container[]; removed: readonly string[] }
): void {
    const linked = linkedIds(held);
    for (const row of batch.rows) {
        if (!linked.has(row.id)) {
            continue;
        }
        if (row.deletedAt) {
            targets.delete(row.id);
        } else {
            targets.set(row.id, row);
        }
    }
    for (const id of batch.removed) {
        targets.delete(id);
    }
}

/** The targets {@link PagedChildren.refreshTargets} has been asked about and not yet asked for. */
interface TargetRefresh {
    readonly pending: Set<string>;
    timer: ReturnType<typeof setTimeout> | undefined;
    /** The batch being gathered, settled once its answer is applied (or the listing is disposed). */
    batch: { done: Promise<void>; settle: () => void } | undefined;
}

/** How long a refresh waits for more ids to share its request: a mirror pass is a burst of nudges. */
const refreshBatchMs = 50;

/** Queues the held link targets among `ids` for one batched {@link resolveTargets}. */
function queueTargetRefresh(
    refresh: TargetRefresh,
    ids: readonly string[],
    held: readonly Container[],
    resolve: (ids: readonly string[]) => Promise<void>
): Promise<void> {
    const linked = linkedIds(held);
    for (const id of ids) {
        if (linked.has(id)) {
            refresh.pending.add(id);
        }
    }
    if (refresh.pending.size === 0) {
        return refresh.batch?.done ?? Promise.resolve();
    }
    if (!refresh.batch) {
        let settle = () => {};
        const done = new Promise<void>((resolveDone) => (settle = resolveDone));
        refresh.batch = { done, settle };
        refresh.timer = setTimeout(() => {
            const batch = refresh.batch!;
            const asked = [...refresh.pending];
            refresh.pending.clear();
            refresh.batch = undefined;
            void resolve(asked).finally(batch.settle);
        }, refreshBatchMs);
    }
    return refresh.batch.done;
}

/** Drops a refresh still gathering, settling whoever waits on it. */
function cancelTargetRefresh(refresh: TargetRefresh): void {
    clearTimeout(refresh.timer);
    refresh.pending.clear();
    refresh.batch?.settle();
    refresh.batch = undefined;
}

/**
 * What a link points at, wearing the link's own id.
 *
 * The id has to stay the link's: it is what was clicked, what the tree knows the row by, and what
 * `open` must be given. Everything on the screen — title, type, icon — is the target's, which is
 * what the sidebar has always drawn and therefore what "the same row" has to mean here.
 */
function withLinkTargets(rows: readonly Container[], targets: ReadonlyMap<string, Container>): Container[] {
    return rows.map((row) => {
        const target = row.linkTo === null ? undefined : targets.get(row.linkTo);
        return target === undefined ? row : { ...target, id: row.id, parentId: row.parentId, linkTo: row.linkTo };
    });
}

/**
 * The rows a pushed batch leaves, or `undefined` when it touched none of them, and the rows it
 * could not place. See {@link PagedChildren.absorb}.
 */
function absorbBatch(
    rows: readonly Container[],
    batch: { rows: readonly Container[]; removed: readonly string[] },
    belongs: (row: Container) => boolean
): { kept: Container[] | undefined; unplaceable: Container[] } {
    const held = new Map(rows.map((row) => [row.id, row]));
    const unplaceable: Container[] = [];
    let touched = false;

    for (const row of batch.rows) {
        // Truthiness, not `!== null`: a row is in the trash when it says so, and a field an older
        // server did not send is not a deletion.
        const gone = Boolean(row.deletedAt) || !belongs(row);
        if (held.has(row.id)) {
            if (gone) {
                held.delete(row.id);
            } else {
                held.set(row.id, row);
            }
            touched = true;
        } else if (!gone) {
            unplaceable.push(row);
        }
    }
    for (const id of batch.removed) {
        if (held.delete(id)) {
            touched = true;
        }
    }
    if (!touched) {
        return { kept: undefined, unplaceable };
    }
    // Order is left exactly as it was. A rename can change where a row belongs in a
    // title-ordered listing, and moving it here would reorder one row against a page the
    // server sorted — the next reload is what settles that, as it always was.
    const remaining = rows.flatMap((row) => {
        const kept = held.get(row.id);
        return kept ? [kept] : [];
    });
    return { kept: remaining, unplaceable };
}

/** Asks `loadMore` for page after page until the cursor runs out, or stops moving. */
async function loadRemaining(state: PagingState, loadMore: () => Promise<void>): Promise<void> {
    const { cursor } = state;
    while (cursor.value !== undefined && !state.disposed) {
        const before = cursor.value;
        await loadMore();
        if (cursor.value === before) {
            // The page failed, or another load replaced this one. Either way, asking for the same
            // page for ever is the one option that helps nobody.
            return;
        }
    }
}

/** The loads a listing makes: a fresh run of pages, one more page, the rest, and a reload. */
interface PageLoader {
    load(pages: number): Promise<void>;
    loadMore(): Promise<void>;
    loadRest(): Promise<void>;
    reload(): Promise<void>;
}

/** What the page loader works against: the shared state, the caller's fetch and what it is asked with. */
interface PageSource {
    readonly state: PagingState;
    readonly fetchPage: (options: PageRequest) => Promise<ChildPage>;
    /** What a page after a cursor is asked with. */
    readonly ask: (after: string | undefined) => PageRequest;
    /** Resolves a page's link targets — all of them when `fresh`, otherwise only the unknown ones. */
    readonly follow: (page: readonly Container[], fresh: boolean) => Promise<void>;
    readonly onError: ((error: unknown) => void) | undefined;
}

/** Fetches up to `pages` pages from the first and, if load `mine` is still current, puts them on screen. */
async function takePages(source: PageSource, pages: number, mine: number): Promise<void> {
    const { state, fetchPage, ask, follow } = source;
    const { rows, status, cursor, hasMore } = state;
    const collected: Container[] = [];
    let after: string | undefined;
    let taken = 0;
    for (; taken < pages; taken += 1) {
        const page = await fetchPage(ask(after));
        if (mine !== state.generation || state.disposed) {
            return;
        }
        collected.push(...page.items);
        void follow(page.items, true);
        after = page.next;
        if (!after) {
            taken += 1;
            break;
        }
    }
    rows.value = collected;
    cursor.value = after;
    hasMore.value = after !== undefined;
    state.pagesTaken = taken;
    status.value = "ready";
}

/** Starts a new load of `pages` pages, superseding any in flight; a failure marks the listing failed. */
async function loadPages(source: PageSource, pages: number): Promise<void> {
    const { state, onError } = source;
    const { status, busy } = state;
    const mine = ++state.generation;
    busy.value = true;
    try {
        await takePages(source, pages, mine);
    } catch (error) {
        if (mine === state.generation && !state.disposed) {
            status.value = "failed";
            onError?.(error);
        }
    } finally {
        if (mine === state.generation) {
            busy.value = false;
        }
    }
}

/** Appends the page after the cursor, unless a page is in flight or there is none. */
async function loadNextPage(source: PageSource): Promise<void> {
    const { state, fetchPage, ask, follow, onError } = source;
    const { rows, busy, cursor, hasMore } = state;
    if (busy.value || cursor.value === undefined || state.disposed) {
        return;
    }
    const mine = state.generation;
    busy.value = true;
    try {
        const page = await fetchPage(ask(cursor.value));
        if (mine !== state.generation || state.disposed) {
            return;
        }
        rows.value = [...rows.value, ...page.items];
        void follow(page.items, false);
        cursor.value = page.next;
        hasMore.value = page.next !== undefined;
        state.pagesTaken += 1;
    } catch (error) {
        onError?.(error);
        // Deliberately not `status = failed`: the rows already on screen are still good, and
        // replacing a listing somebody is reading with an error card because its *fourth* page
        // timed out loses more than it explains. The footer still says there is more.
    } finally {
        if (mine === state.generation) {
            busy.value = false;
        }
    }
}

/** Builds the loader over the shared state and the caller's fetch. */
function createPageLoader(source: PageSource): PageLoader {
    const { state } = source;

    function load(pages: number): Promise<void> {
        return loadPages(source, pages);
    }

    function loadMore(): Promise<void> {
        return loadNextPage(source);
    }

    function loadRest(): Promise<void> {
        return loadRemaining(state, loadMore);
    }

    async function reload(): Promise<void> {
        await load(Math.max(1, state.pagesTaken));
    }

    return { load, loadMore, loadRest, reload };
}

/** The inputs a listing is asked with: the search box and the chosen order. */
interface ListingInputs {
    readonly query: Ref<string>;
    readonly sort: Ref<ChildrenSort>;
    readonly direction: Ref<SortDirection>;
}

/**
 * What to ask for, which is not simply "the query and the sort".
 *
 * **A search is not sorted.** While there is a query the level comes back in the server's own
 * order, and the listing hides its sort control to say so (`ContainerList`): the rows are an
 * answer to a question rather than a folder somebody is browsing, and re-alphabetising an answer
 * throws away the only ordering that had anything to do with what was typed. The chosen sort is
 * not forgotten — it is waiting for the box to be cleared.
 */
function pageRequest(inputs: ListingInputs, after: string | undefined): PageRequest {
    const { query, sort, direction } = inputs;
    const searching = query.value !== "";
    return {
        after,
        query: query.value || undefined,
        sort: searching ? undefined : sort.value,
        dir: searching ? undefined : direction.value
    };
}

/** Watches the inputs: a new query reloads from one page after `debounceMs`, a new order at once. */
function reloadOnInputs(state: PagingState, inputs: ListingInputs, loader: PageLoader, debounceMs: number): void {
    watch(inputs.query, () => {
        clearTimeout(state.debounce);
        // The rows on screen are for the old query and are about to be wrong, but blanking them on
        // every keystroke makes the list flash. They stay until the answer arrives; `busy` is what
        // says the count cannot be trusted yet.
        state.debounce = setTimeout(() => {
            state.pagesTaken = 0;
            void loader.load(1);
        }, debounceMs);
    });

    /**
     * A different order is a different first page, so the paging starts again.
     *
     * Undebounced, and `pagesTaken` deliberately kept: somebody who has scrolled through four pages
     * of a folder and then reverses the order is asking to see the *other* end of the same list, and
     * handing them one page of it would look like a listing that had shrunk. `load` re-takes as many
     * pages as were on screen, which is what a reload after a change event already does.
     */
    watch([inputs.sort, inputs.direction], () => {
        clearTimeout(state.debounce);
        void loader.load(Math.max(1, state.pagesTaken));
    });
}

/**
 * Applies rows that arrived on their own, and says what it could not place (ADR 0103).
 *
 * A listing used to be kept current by re-fetching it whenever the server said something in it
 * had changed — the whole page in hand thrown away to learn one new title. The server sends the
 * row now, so a row this listing is already showing is corrected in place, and one that has been
 * deleted, removed, or moved out from under this level simply leaves.
 *
 * What it will **not** do is decide where a row it has never seen belongs. This listing is paged,
 * ordered by whatever was chosen and possibly narrowed by a query; a new container's position in
 * that is a question only the server's own listing can answer, and guessing it puts rows in the
 * wrong place or shows them past the end of a page nobody has fetched. Those are returned instead,
 * and the caller decides — which in practice means a debounced {@link PagedChildren.reload}.
 *
 * A row that is the **target** of a link on screen is applied to that link too, since the link row
 * draws its target's title and type — see {@link absorbTargets}.
 *
 * `belongs` is how a generic listing asks a question about a specific level: the composable is
 * given its page fetcher rather than a parent id, so it has no opinion of its own about what is
 * in it.
 */
function absorbInto(
    rows: Ref<Container[]>,
    targets: Map<string, Container>,
    batch: { rows: readonly Container[]; removed: readonly string[] },
    belongs: (row: Container) => boolean
): Container[] {
    absorbTargets(rows.value, targets, batch);
    const { kept, unplaceable } = absorbBatch(rows.value, batch, belongs);
    if (kept) {
        rows.value = kept;
    }
    return unplaceable;
}

/**
 * The paging state machine behind a listing, shared for the same reason {@link ContainerList} is.
 *
 * The *fetch* is the caller's: the shell reaches the platform through its own client and a plugin
 * through `ctx.containers`, and neither may become the other. Everything that surrounds it — how many
 * pages are in hand, what a search does to them, what a change event should reload — is identical in
 * both, and was the half where the two copies would have drifted, because it is the half with the
 * awkward cases in it.
 *
 * **Searching is a reload, not a filter.** A new query throws away the pages in hand and asks the
 * server again from the first one. Filtering what had been fetched would search however far somebody
 * happened to have scrolled — which is not a smaller answer, it is a wrong one, and it looks exactly
 * like a right one.
 */
export function usePagedChildren(
    fetchPage: (options: PageRequest) => Promise<ChildPage>,
    options: PagedChildrenOptions = {}
): PagedChildren {
    const debounceMs = options.debounceMs ?? 200;

    const rows = ref<Container[]>([]) as Ref<Container[]>;
    /** Link target id → the container, once fetched. Shared across pages: a target repeats. */
    const targets = shallowReactive(new Map<string, Container>());
    const status = ref<"loading" | "ready" | "failed">("loading");
    const query = ref("");
    const sort = ref<ChildrenSort>("tree");
    const direction = ref<SortDirection>("asc");
    const busy = ref(false);
    const cursor = ref<string | undefined>(undefined);
    const hasMore = ref(false);

    const state: PagingState = { rows, status, busy, cursor, hasMore, pagesTaken: 0, generation: 0, disposed: false };

    const items = computed(() => withLinkTargets(rows.value, targets));

    const inputs: ListingInputs = { query, sort, direction };
    const loader = createPageLoader({
        state,
        fetchPage,
        ask: (after) => pageRequest(inputs, after),
        follow: (page, fresh) => followLinks(page, targets, options, fresh),
        onError: options.onError
    });

    reloadOnInputs(state, inputs, loader, debounceMs);
    const refresh: TargetRefresh = { pending: new Set(), timer: undefined, batch: undefined };

    void loader.load(1);

    return {
        items,
        absorb: (batch, belongs) => absorbInto(rows, targets, batch, belongs),
        refreshTargets: (ids) =>
            queueTargetRefresh(refresh, ids, rows.value, (asked) => resolveTargets(asked, targets, options)),
        status,
        query,
        sort,
        direction,
        busy,
        hasMore,
        loadMore: loader.loadMore,
        loadRest: loader.loadRest,
        reload: loader.reload,
        dispose: () => {
            state.disposed = true;
            state.generation += 1;
            clearTimeout(state.debounce);
            cancelTargetRefresh(refresh);
        }
    };
}
