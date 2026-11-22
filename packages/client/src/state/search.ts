import { ApiRequestError, type ContainerTypeDescriptor } from "@/lib/api";
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import type { SearchHit, SearchQuery, SearchResponse } from "@note/protocol";
import { computed, reactive, ref, shallowRef, watch, type ComputedRef, type Ref } from "vue";

/**
 * The state behind every search surface. The palette, the full view at `/search` and the container
 * picker ask the same question of the same endpoint and differ only in what they show, so they share
 * one controller rather than three copies of debounce-and-abort bookkeeping.
 *
 * A controller is created per surface instead of living at module scope: two of them can be alive at
 * once (the palette over the full view), and a shared one would have the palette's keystrokes rewrite
 * the results behind it.
 */

/** Whether the command palette is showing (Note.md §6.3). */
export const paletteOpen: Ref<boolean> = ref(false);

/** What the palette starts with — set when something opens it with a term already in hand. */
export const paletteSeed: Ref<string> = ref("");

/**
 * The container types the instance knows about, cached for the lifetime of the tab. Search results
 * name a type and nothing else, so this is what turns `"document"` into a label and a lucide icon —
 * and it is the vocabulary of the full view's type filter. Plugins only change it on install, which
 * reloads the shell, so one fetch is enough.
 */
const types = shallowRef<ContainerTypeDescriptor[]>([]);
let typesPending: Promise<void> | undefined;

/** The cached catalogue; empty until {@link ensureContainerTypes} has answered. */
export const containerTypes: ComputedRef<readonly ContainerTypeDescriptor[]> = computed(() => types.value);

/** Fetches the catalogue once per tab; a failed fetch may be retried. */
export function ensureContainerTypes(): Promise<void> {
    typesPending ??= api
        .listContainerTypes()
        .then((descriptors) => {
            types.value = descriptors;
        })
        .catch((error) => {
            // A missing catalogue costs labels and icons, not results; the search still works.
            logger.warn("could not load the container types", error);
            typesPending = undefined;
        });
    return typesPending;
}

/** The catalogue's entry for a type, if it has one yet. */
export function describeContainerType(type: string): ContainerTypeDescriptor | undefined {
    return types.value.find((descriptor) => descriptor.type === type);
}

/** What narrows a search besides its words. */
export interface SearchFilters {
    /** Container types to keep. Empty means every type the user can see. */
    types: string[];
    /** Restrict to a subtree: this container and everything beneath it. */
    containerId?: string;
    /**
     * `yyyy-mm-dd`, as the date inputs produce it. Widened to a whole day on the way out.
     *
     * Two ranges, on two different questions: when a thing last changed, and when it was made. Both
     * are about the **thing** and not about this instance's copy of it (ADR 0184) — a mail sent in
     * March is found by March however long it sat on the server before anybody mirrored it.
     */
    from?: string;
    to?: string;
    createdFrom?: string;
    createdTo?: string;
}

/** Where a controller's current search is. */
export type SearchStatus = "idle" | "loading" | "ready" | "error";

/** What actually performs a search. Injected so the controller can be tested without a network. */
export type SearchRunner = (query: SearchQuery, signal: AbortSignal) => Promise<SearchResponse>;

/** How a surface's controller differs from the default one. */
export interface SearchControllerOptions {
    runner?: SearchRunner;
    /** Hits per page. The API caps it at 50. */
    limit?: number;
    debounceMs?: number;
    /** Types the surface is fixed to, on top of whatever the user picks (the picker's `types`). */
    types?: string[];
}

/**
 * Long enough that a fast typist causes one request rather than eight, short enough that the list
 * feels like it is following the keyboard. The abort on every change is what makes the shorter end of
 * that range affordable.
 */
export const defaultDebounceMs = 180;

/** One surface's search: see {@link createSearchController}. */
export interface SearchController {
    readonly term: Ref<string>;
    /** Reactive; mutate in place. Every change re-runs the query through the same debounce. */
    readonly filters: SearchFilters;
    readonly hits: Ref<SearchHit[]>;
    readonly status: Ref<SearchStatus>;
    readonly error: Ref<string | undefined>;
    readonly hasMore: Ref<boolean>;
    readonly loadingMore: Ref<boolean>;
    /** Runs now, skipping the debounce — for an explicit submit or a filter the user just clicked. */
    runNow(): void;
    /** Appends the next page. Does nothing while one is already on its way. */
    loadMore(): void;
    /** Empties the results and cancels anything outstanding, without touching the term or filters. */
    clear(): void;
    /** Stops the watcher and aborts the in-flight request. Call it when the surface goes away. */
    dispose(): void;
}

/**
 * Turns the UI's state into the wire query. Kept separate from the controller because it is the part
 * with rules — day widening, dropped empties — and rules deserve a test that does not need timers.
 */
export function toSearchQuery(
    term: string,
    filters: SearchFilters,
    page: { limit: number; offset: number } = { limit: 20, offset: 0 }
): SearchQuery {
    const query: SearchQuery = { q: term.trim(), limit: page.limit, offset: page.offset };
    if (filters.types.length > 0) {
        query.type = [...filters.types];
    }
    if (filters.containerId) {
        query.container = filters.containerId;
    }
    // The date inputs give a day, the API takes an instant. The bounds are inclusive, so "from the
    // 3rd to the 3rd" has to cover the whole of the 3rd. UTC rather than the browser's zone: the
    // server stores instants in UTC and a day that means something different per viewer would make
    // a shared search URL return different results for two people looking at it together.
    if (filters.from) {
        query.from = `${filters.from}T00:00:00.000Z`;
    }
    if (filters.to) {
        query.to = `${filters.to}T23:59:59.999Z`;
    }
    if (filters.createdFrom) {
        query.createdFrom = `${filters.createdFrom}T00:00:00.000Z`;
    }
    if (filters.createdTo) {
        query.createdTo = `${filters.createdTo}T23:59:59.999Z`;
    }
    return query;
}

/** One controller's refs and its debounce-and-abort bookkeeping, shared by the functions below. */
interface SearchState extends Pick<
    SearchController,
    "term" | "filters" | "hits" | "status" | "error" | "hasMore" | "loadingMore"
> {
    readonly runner: SearchRunner;
    readonly limit: number;
    readonly debounceMs: number;
    timer: ReturnType<typeof setTimeout> | undefined;
    inFlight: AbortController | undefined;
    /**
     * Every run takes a ticket. `AbortController` already stops the request, but the runner is an
     * injected function and a rejected fetch still resolves through a microtask or two, so the ticket
     * is what guarantees a superseded answer can never be written into `hits`.
     */
    ticket: number;
}

/**
 * Whether anything besides the words narrows this search. A filter is a question on its own —
 * "every document changed this week" — and since Milestone 6 the API takes one with an empty `q`.
 */
function anyFilter(filters: SearchFilters): boolean {
    return (
        filters.types.length > 0 ||
        filters.containerId !== undefined ||
        filters.from !== undefined ||
        filters.to !== undefined ||
        filters.createdFrom !== undefined ||
        filters.createdTo !== undefined
    );
}

/** Aborts the request in flight, if any. */
function cancelInFlight(state: SearchState): void {
    state.inFlight?.abort();
    state.inFlight = undefined;
}

/** Clears a debounced run that has not started. */
function cancelPending(state: SearchState): void {
    if (state.timer !== undefined) {
        clearTimeout(state.timer);
        state.timer = undefined;
    }
}

/** Supersedes whatever is in flight and empties the results back to `idle`. */
function resetResults(state: SearchState): void {
    state.ticket += 1;
    state.hits.value = [];
    state.hasMore.value = false;
    state.loadingMore.value = false;
    state.status.value = "idle";
    state.error.value = undefined;
}

/** One run: the first page when `offset` is 0, the next page otherwise. */
async function run(state: SearchState, offset: number): Promise<void> {
    cancelPending(state);
    cancelInFlight(state);

    const trimmed = state.term.value.trim();
    if (trimmed === "" && !anyFilter(state.filters)) {
        // An empty box with nothing narrowing it is not a question — the API answers it with
        // nothing, and asking would cost a round trip to be told so. The surface decides what to
        // show instead: the start page offers what you have been opening.
        resetResults(state);
        return;
    }

    const controller = new AbortController();
    state.inFlight = controller;
    const mine = (state.ticket += 1);
    if (offset === 0) {
        state.status.value = "loading";
    } else {
        state.loadingMore.value = true;
    }

    try {
        const response = await state.runner(
            toSearchQuery(trimmed, state.filters, { limit: state.limit, offset }),
            controller.signal
        );
        if (mine !== state.ticket) {
            return;
        }
        state.hits.value = offset === 0 ? response.hits : [...state.hits.value, ...response.hits];
        state.hasMore.value = response.hasMore;
        state.status.value = "ready";
        state.error.value = undefined;
    } catch (thrown) {
        // An abort arrives here as an ordinary rejection — `ApiClient` turns every fetch failure
        // into an `ApiRequestError`, including `AbortError` — so the signal, not the error, is
        // what tells a cancellation apart from a server that is down.
        if (mine !== state.ticket || controller.signal.aborted) {
            return;
        }
        logger.warn("search failed", thrown);
        state.status.value = "error";
        state.error.value = thrown instanceof ApiRequestError ? thrown.message : "Search failed";
    } finally {
        if (state.inFlight === controller) {
            state.inFlight = undefined;
        }
        if (mine === state.ticket) {
            state.loadingMore.value = false;
        }
    }
}

/** Debounces a fresh first-page run. */
function schedule(state: SearchState): void {
    cancelPending(state);
    // Aborted here rather than when the timer fires: the moment the term changes, the answer on
    // its way is about a question that no longer exists, and holding the socket open for it only
    // delays the one that matters.
    cancelInFlight(state);
    state.timer = setTimeout(() => {
        state.timer = undefined;
        void run(state, 0);
    }, state.debounceMs);
}

/** A controller's refs, in the order the controller always created them, and its empty bookkeeping. */
function createSearchState(options: SearchControllerOptions): SearchState {
    const term = ref("");
    const filters = reactive<SearchFilters>({ types: [...(options.types ?? [])] });
    const hits = shallowRef<SearchHit[]>([]);
    const status = ref<SearchStatus>("idle");
    const error = ref<string | undefined>(undefined);
    const hasMore = ref(false);
    const loadingMore = ref(false);

    const state: SearchState = {
        runner: options.runner ?? ((query, signal) => api.search(query, signal)),
        limit: options.limit ?? 20,
        debounceMs: options.debounceMs ?? defaultDebounceMs,
        term,
        filters,
        hits,
        status,
        error,
        hasMore,
        loadingMore,
        timer: undefined,
        inFlight: undefined,
        ticket: 0
    };
    return state;
}

/** A search surface's controller: its own term, filters and results, debounced and abortable. */
export function createSearchController(options: SearchControllerOptions = {}): SearchController {
    const state = createSearchState(options);
    const { term, filters, hits, status, error, hasMore, loadingMore } = state;

    const stop = watch(
        () =>
            [
                term.value,
                filters.types.join("\u0000"),
                filters.containerId,
                filters.from,
                filters.to,
                filters.createdFrom,
                filters.createdTo
            ] as const,
        () => schedule(state)
    );

    return {
        term,
        filters,
        hits,
        status,
        error,
        hasMore,
        loadingMore,
        runNow(): void {
            void run(state, 0);
        },
        loadMore(): void {
            if (!hasMore.value || loadingMore.value || status.value === "loading") {
                return;
            }
            void run(state, hits.value.length);
        },
        clear(): void {
            cancelPending(state);
            cancelInFlight(state);
            resetResults(state);
        },
        dispose(): void {
            stop();
            cancelPending(state);
            cancelInFlight(state);
        }
    };
}
