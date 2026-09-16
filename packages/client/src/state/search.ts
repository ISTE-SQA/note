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

export const containerTypes: ComputedRef<readonly ContainerTypeDescriptor[]> = computed(() => types.value);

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

export function describeContainerType(type: string): ContainerTypeDescriptor | undefined {
    return types.value.find((descriptor) => descriptor.type === type);
}

export interface SearchFilters {
    /** Container types to keep. Empty means every type the user can see. */
    types: string[];
    /** Restrict to a subtree: this container and everything beneath it. */
    containerId?: string;
    /**
     * `yyyy-mm-dd`, as the date inputs produce it. Widened to a whole day on the way out.
     *
     * Two ranges, on two different questions: when a thing last changed, and when it was made. Both
     * are about the **thing** and not about this instance's copy of it (ADR 0182) — a mail sent in
     * March is found by March however long it sat on the server before anybody mirrored it.
     */
    from?: string;
    to?: string;
    createdFrom?: string;
    createdTo?: string;
}

export type SearchStatus = "idle" | "loading" | "ready" | "error";

/** What actually performs a search. Injected so the controller can be tested without a network. */
export type SearchRunner = (query: SearchQuery, signal: AbortSignal) => Promise<SearchResponse>;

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

export function createSearchController(options: SearchControllerOptions = {}): SearchController {
    const runner: SearchRunner = options.runner ?? ((query, signal) => api.search(query, signal));
    const limit = options.limit ?? 20;
    const debounceMs = options.debounceMs ?? defaultDebounceMs;

    const term = ref("");
    const filters = reactive<SearchFilters>({ types: [...(options.types ?? [])] });
    const hits = shallowRef<SearchHit[]>([]);
    const status = ref<SearchStatus>("idle");
    const error = ref<string | undefined>(undefined);
    const hasMore = ref(false);
    const loadingMore = ref(false);

    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight: AbortController | undefined;
    /**
     * Every run takes a ticket. `AbortController` already stops the request, but the runner is an
     * injected function and a rejected fetch still resolves through a microtask or two, so the ticket
     * is what guarantees a superseded answer can never be written into `hits`.
     */
    let ticket = 0;

    /**
     * Whether anything besides the words narrows this search. A filter is a question on its own —
     * "every document changed this week" — and since Milestone 6 the API takes one with an empty `q`.
     */
    function anyFilter(): boolean {
        return (
            filters.types.length > 0 ||
            filters.containerId !== undefined ||
            filters.from !== undefined ||
            filters.to !== undefined
        );
    }

    function cancelInFlight(): void {
        inFlight?.abort();
        inFlight = undefined;
    }

    function cancelPending(): void {
        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }
    }

    async function run(offset: number): Promise<void> {
        cancelPending();
        cancelInFlight();

        const trimmed = term.value.trim();
        if (trimmed === "" && !anyFilter()) {
            // An empty box with nothing narrowing it is not a question — the API answers it with
            // nothing, and asking would cost a round trip to be told so. The surface decides what to
            // show instead: the start page offers what you have been opening.
            ticket += 1;
            hits.value = [];
            hasMore.value = false;
            loadingMore.value = false;
            status.value = "idle";
            error.value = undefined;
            return;
        }

        const controller = new AbortController();
        inFlight = controller;
        const mine = (ticket += 1);
        if (offset === 0) {
            status.value = "loading";
        } else {
            loadingMore.value = true;
        }

        try {
            const response = await runner(toSearchQuery(trimmed, filters, { limit, offset }), controller.signal);
            if (mine !== ticket) {
                return;
            }
            hits.value = offset === 0 ? response.hits : [...hits.value, ...response.hits];
            hasMore.value = response.hasMore;
            status.value = "ready";
            error.value = undefined;
        } catch (thrown) {
            // An abort arrives here as an ordinary rejection — `ApiClient` turns every fetch failure
            // into an `ApiRequestError`, including `AbortError` — so the signal, not the error, is
            // what tells a cancellation apart from a server that is down.
            if (mine !== ticket || controller.signal.aborted) {
                return;
            }
            logger.warn("search failed", thrown);
            status.value = "error";
            error.value = thrown instanceof ApiRequestError ? thrown.message : "Search failed";
        } finally {
            if (inFlight === controller) {
                inFlight = undefined;
            }
            if (mine === ticket) {
                loadingMore.value = false;
            }
        }
    }

    function schedule(): void {
        cancelPending();
        // Aborted here rather than when the timer fires: the moment the term changes, the answer on
        // its way is about a question that no longer exists, and holding the socket open for it only
        // delays the one that matters.
        cancelInFlight();
        timer = setTimeout(() => {
            timer = undefined;
            void run(0);
        }, debounceMs);
    }

    const stop = watch(
        () =>
            [
                term.value,
                filters.types.join(" "),
                filters.containerId,
                filters.from,
                filters.to,
                filters.createdFrom,
                filters.createdTo
            ] as const,
        () => schedule()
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
            void run(0);
        },
        loadMore(): void {
            if (!hasMore.value || loadingMore.value || status.value === "loading") {
                return;
            }
            void run(hits.value.length);
        },
        clear(): void {
            cancelPending();
            cancelInFlight();
            ticket += 1;
            hits.value = [];
            hasMore.value = false;
            loadingMore.value = false;
            status.value = "idle";
            error.value = undefined;
        },
        dispose(): void {
            stop();
            cancelPending();
            cancelInFlight();
        }
    };
}
