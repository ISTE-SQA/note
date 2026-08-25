import { ApiRequestError } from "@/lib/api";
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import { containerInstance } from "@/state/container-instances";
import { ensureInstanceSettings, instanceSettings } from "@/state/instance";
import { toSearchQuery } from "@/state/search";
import type { SearchHit } from "@note/protocol";
import type { ContainerSearchHit } from "@note/plugin-api";
import { useLocalStorage, type RemovableRef } from "@vueuse/core";
import { reactive, ref, shallowReactive, shallowRef, watch, type Ref } from "vue";

/**
 * The state behind the container search panel — `Ctrl+F` inside whatever is open (ADR 0059).
 *
 * There is one panel per **view**, not per container and not per pane. The same document open in two
 * panes has two of these, for the reason `state/view-state.ts` gives at length: they are two views,
 * they are being used to look at different things, and a shared query would have one pane's typing
 * rewrite the other's results.
 *
 * It is a registry of its own rather than entries in a {@link import("./view-state").ViewScope}
 * because a panel has a **disposer** — a watcher and a request or an iterator in flight — and a view
 * scope hands back plain refs it never has to clean up.
 *
 * ## Two sources, one list
 *
 * A panel asks whichever of these can answer, decided per run rather than once, because a container's
 * instance may not have finished mounting when the first keystroke arrives:
 *
 * - **the plugin**, when the mounted instance's type has `search` (ADR 0059) — an async iterable,
 *   pulled a page at a time and left open between pages;
 * - **the platform**, otherwise — `GET /api/search?container=…`, which walks the subtree server-side
 *   and is a better answer than most plugins could write.
 *
 * Both produce {@link ContainerSearchHit}, so nothing above this has to know which answered.
 *
 * Nothing here imports the layout or the navigator. The layout calls {@link retainContainerSearches}
 * when it prunes view scopes; opening a hit is `components/search/navigate.ts`'s. Keeping the
 * dependency one-way is what stops this and `state/layout.ts` from importing each other.
 */

/**
 * The panel's width, shared by every panel and remembered across sessions — the sidebar's arrangement
 * (`state/shell.ts`) and for the same reason. Somebody who widens it once has said how wide they want
 * a result list, not how wide they want *this* result list; a width per view would have to be
 * re-dragged in every tab.
 *
 * Whether a panel is **open** is per view, because that is a statement about one thing you are doing.
 */
export const searchPanelWidth: RemovableRef<number> = useLocalStorage("note.container-search-width", 340);

/** Narrower than this and a hit's title, path and snippet stop fitting on any line. */
export const searchPanelMinWidth = 260;

/** Past this it is not a panel beside the container any more; it is a second pane. */
export const searchPanelMaxWidth = 720;

/** Dragged narrower than this, the edge closes the panel instead of resizing it. */
export const searchPanelCollapseAt = 200;

/** Hits per page, for both sources. The API caps its own at 50. */
const pageSize = 20;

/**
 * Long enough that a fast typist causes one search rather than eight, short enough that the list
 * feels like it is following the keyboard. `state/search.ts` picked it for the palette; the abort on
 * every change is what makes the shorter end of the range affordable, and that is true here too.
 */
const debounceMs = 180;

export type ContainerSearchStatus = "idle" | "loading" | "ready" | "error";

/**
 * What a panel can narrow by, beside the container it is attached to.
 *
 * A subset of the palette's {@link import("./search").SearchFilters} rather than the whole of it, and
 * the same shape so that one component draws both.
 */
export interface ContainerSearchFilters {
    /** Container types to keep. Empty means every type beneath this container. */
    types: string[];
    /** `yyyy-mm-dd`, as the date inputs produce it. Widened to a whole day on the way out. */
    from?: string;
    to?: string;
}

/** Which of the two answered. The panel says so when it is the plugin, because the rules differ. */
export type ContainerSearchSource = "platform" | "plugin";

export interface ContainerSearchPanel {
    readonly viewKey: string;
    /** The container this panel searches inside, which is whatever its view is showing. */
    readonly containerId: string;
    readonly open: Ref<boolean>;
    readonly term: Ref<string>;
    /**
     * The same filters the palette has, minus the one this panel *is* (ADR 0059).
     *
     * `containerId` is deliberately absent: the panel is already scoped to the container it is
     * attached to, and a second "inside" would be a filter whose value is the answer to a question
     * nobody asked twice. What is left is type and date, which narrow a big subtree — a mail account
     * with four thousand mails under it, a folder with a year of everything in it — and which the
     * platform's index answers for free.
     *
     * Reactive and mutated in place, as the palette's are, and watched: changing one re-runs the
     * search through the same debounce as typing.
     */
    readonly filters: ContainerSearchFilters;
    readonly hits: Ref<ContainerSearchHit[]>;
    readonly status: Ref<ContainerSearchStatus>;
    readonly error: Ref<string | undefined>;
    readonly hasMore: Ref<boolean>;
    readonly loadingMore: Ref<boolean>;
    readonly source: Ref<ContainerSearchSource>;
    /**
     * The upstream had more than it was asked for (ADR 0062).
     *
     * Said out loud because the alternative reading is wrong in a way that matters: a list of twenty
     * with no note is a claim that there are twenty.
     */
    readonly upstreamTruncated: Ref<boolean>;
    /**
     * The upstream could not be reached, and the local answer is all there is.
     *
     * Distinct from `error`, which means the panel has nothing: here it has the index's answer and is
     * missing the other half, and a reader who is not told that will read "nothing else matches".
     */
    readonly upstreamFailed: Ref<boolean>;
    /**
     * Whether the upstream was **not asked**, because a date filter is set (ADR 0062).
     *
     * Separate from `upstreamFailed` because it is not a failure and the reader needs a different
     * sentence: nothing went wrong, the question simply does not travel.
     */
    readonly upstreamSkipped: Ref<boolean>;
    /**
     * Whether the upstream was not asked because **this instance does not do that** (ADR 0065).
     *
     * A third reason distinct from the other two, and the only one that is nobody's fault: the server
     * is fine, the query travels perfectly well, and an administrator has decided that searches stay
     * on this machine. Said rather than swallowed because a mirror whose upstream is never searched
     * answers a strict subset of what it holds, and a reader who has not been told that reads the
     * short list as the whole list — the same argument as `upstreamTruncated`, one level up.
     */
    readonly upstreamForbidden: Ref<boolean>;
    /**
     * What the upstream half of the list is called — "Rocket.Chat", "the mail server".
     *
     * Empty when the provider did not say, and the panel then falls back to naming it by what it is
     * rather than by what it is called.
     */
    readonly upstreamSource: Ref<string>;
    /** Which hit the keyboard is on; `-1` for none. Reset whenever the results are replaced. */
    readonly cursor: Ref<number>;
    /**
     * Bumped every time something asks for the box to take the caret.
     *
     * A counter rather than a boolean because the interesting case is `Ctrl+F` pressed while the panel
     * is *already* open, which changes no other state at all — the panel has to be told again, and a
     * flag that is already true says nothing.
     */
    readonly focusRequest: Ref<number>;
    /** Runs now, skipping the debounce. Resolves when the results have settled. */
    runNow(): Promise<void>;
    /** Appends the next page. Resolves immediately when one is already on its way. */
    loadMore(): Promise<void>;
    /** Stops the watcher and abandons whatever is in flight. */
    dispose(): void;
}

/**
 * The platform's own hit, in the shape a row is drawn from. A whole container, so it is its own id.
 *
 * Exported because all three result lists need it now: this panel held the only converted hits, so the
 * palette and the start page had nothing a plugin row could be handed and fell back to the shell's —
 * which is why the same chat message looked like two different things depending on which box you found
 * it in. It stays *here*, rather than beside `rowContextFor`, because that module reaches the plugin
 * registry and this one deliberately does not.
 */
export function fromIndex(hit: SearchHit): ContainerSearchHit {
    return {
        id: hit.containerId,
        containerId: hit.containerId,
        type: hit.type,
        title: hit.title,
        icon: hit.icon,
        path: hit.path,
        snippet: hit.snippet
    };
}

function create(viewKey: string, containerId: string): ContainerSearchPanel {
    const term = ref("");
    const filters = reactive<ContainerSearchFilters>({ types: [] });
    const hits = shallowRef<ContainerSearchHit[]>([]);
    const status = ref<ContainerSearchStatus>("idle");
    const error = ref<string | undefined>(undefined);
    const hasMore = ref(false);
    const loadingMore = ref(false);
    const source = ref<ContainerSearchSource>("platform");
    /** The upstream had more than it was asked for — see `fromUpstream`. Reset with every query. */
    const upstreamTruncated = ref(false);
    /** The upstream could not be reached. The local answer stands; the panel says the rest is missing. */
    const upstreamFailed = ref(false);
    const upstreamSkipped = ref(false);
    /** The instance forbids reaching out at all — see `fromUpstream`. */
    const upstreamForbidden = ref(false);
    /** The upstream's own name, for the notes about what it could not answer — see `fromUpstream`. */
    const upstreamSource = ref("");
    const cursor = ref(-1);
    const focusRequest = ref(0);

    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight: AbortController | undefined;
    /**
     * The plugin's iterator, held open between pages.
     *
     * A provider is an `AsyncIterable` so that the first hit need not wait for the last; asking for
     * page two by iterating from the beginning again would throw that away and make a mirror re-ask
     * its upstream for everything it had already sent.
     */
    let pulling: AsyncIterator<ContainerSearchHit> | undefined;
    /**
     * Every run takes a ticket. `AbortController` stops the request, but a rejected fetch and an
     * abandoned iterator both still resolve through a microtask or two, so the ticket is what
     * guarantees a superseded answer can never be written into `hits`.
     */
    let ticket = 0;

    function abandon(): void {
        inFlight?.abort();
        inFlight = undefined;
        // `return()` is how an `async *` is told to run its `finally` — a provider holding a socket
        // or a cursor gets to close it rather than being dropped mid-yield.
        void pulling?.return?.(undefined).catch(() => undefined);
        pulling = undefined;
    }

    function cancelPending(): void {
        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }
    }

    async function fromPlugin(mine: number, request: { query: string; signal: AbortSignal }): Promise<boolean> {
        const instance = containerInstance(viewKey);
        if (!instance?.impl.search) {
            return false;
        }
        source.value = "plugin";
        pulling ??= instance.impl
            .search(instance.ctx, { query: request.query, signal: request.signal, limit: pageSize, already: [] })
            [Symbol.asyncIterator]();

        let pulled = 0;
        while (pulled < pageSize) {
            const next = await pulling.next();
            if (mine !== ticket) {
                return true;
            }
            if (next.done) {
                pulling = undefined;
                break;
            }
            pulled += 1;
            // Written through on every hit, not at the end of the page: streaming is the whole reason
            // this is an iterable, and a list that only appears once it is complete has thrown the
            // benefit away. The count is kept separately because `hits` is what the panel is drawing.
            hits.value = [...hits.value, next.value];
        }
        hasMore.value = pulling !== undefined;
        return true;
    }

    async function fromPlatform(mine: number, request: { query: string; signal: AbortSignal }): Promise<void> {
        source.value = "platform";
        const query = toSearchQuery(
            request.query.trim(),
            {
                // `containerId` is the filter that is never cleared: the API answers it with a
                // recursive walk of the subtree (`SearchService.subtreeFilter`), which is the whole of
                // what makes this panel scoped. The rest are the reader's.
                containerId,
                types: filters.types,
                ...(filters.from ? { from: filters.from } : {}),
                ...(filters.to ? { to: filters.to } : {})
            },
            { limit: pageSize, offset: hits.value.length }
        );
        const response = await api.search(query, request.signal);
        if (mine !== ticket) {
            return;
        }
        hits.value = [...hits.value, ...response.hits.map(fromIndex)];
        hasMore.value = response.hasMore;
    }

    /**
     * And then whatever the *upstream* has that this instance does not (ADR 0062).
     *
     * After the platform's page rather than instead of it, and appended rather than merged: the two
     * are ranked by different things, by different software, and there is no combined ordering that
     * means anything. The local answer is a list and the upstream answer is a list after it, which is
     * also what the reader needs to understand about the difference.
     *
     * **First page only.** Upstream paging is somebody else's idea of a page and there is nothing to
     * line it up with — asking again on "load more" would repeat the same hits under the local ones.
     *
     * **A failure here does not fail the panel.** The mail server is unreachable, a token expired, the
     * request timed out; the local answer is on screen and still correct. It is logged and the list
     * stands, which is the whole reason this runs separately.
     */
    async function fromUpstream(mine: number, request: { query: string; signal: AbortSignal }): Promise<void> {
        const instance = containerInstance(viewKey);
        if (!instance?.impl.searchUpstream) {
            return;
        }
        /**
         * **This instance may not reach out at all** (ADR 0065).
         *
         * Checked before the type filter and before the date one because it is a different kind of
         * answer: those are about this query, this is about the deployment. The platform refuses the
         * call regardless — the gate is `UpstreamSearchService`, not this — but a client that asks
         * anyway gets a 403, and a 403 arrives here as `upstreamFailed`, which says "could not reach
         * the mail server". That sentence is false and the reader would act on it, so the shell has to
         * know the policy rather than infer it from an error.
         */
        await ensureInstanceSettings();
        if (mine !== ticket || request.signal.aborted) {
            return;
        }
        if (!instanceSettings.value.upstreamSearch) {
            upstreamForbidden.value = true;
            return;
        }
        /**
         * A **date** filter is a statement about this instance, and the upstream cannot answer it.
         *
         * `from`/`to` narrow by a container's `updatedAt` — when the copy here last changed — and a
         * mail on somebody's server has no copy here and no such date. Asking anyway and appending
         * whatever came back would put rows in the list that the filter says should not be there,
         * which is the failure a filter exists to prevent. So the server is not asked, and the panel
         * says so rather than quietly returning less.
         */
        if (filters.from || filters.to) {
            upstreamSkipped.value = true;
            return;
        }
        try {
            const answer = await instance.impl.searchUpstream(instance.ctx, {
                query: request.query,
                signal: request.signal,
                limit: pageSize,
                // What the index has already said, so the upstream does not say it again. See
                // `ContainerSearchRequest.already`: without it a mirrored message is listed twice, and
                // listed as un-imported for ever, because importing it changes nothing the next
                // search can see.
                already: hits.value
            });
            if (mine !== ticket) {
                return;
            }
            /**
             * The **type** filter, applied here rather than upstream.
             *
             * This one *can* be answered exactly: a hit declares its own type, so the same filter that
             * narrowed the index's answer narrows this one, and both ends of the list mean the same
             * thing. Filtering after the fetch can leave it shorter than the server would have made it
             * — the bound is on what was asked for, not on what matched — which is the same shape as
             * `truncated` and is why that note exists.
             */
            const kept =
                filters.types.length > 0 ? answer.hits.filter((hit) => filters.types.includes(hit.type)) : answer.hits;
            hits.value = [...hits.value, ...kept];
            upstreamTruncated.value = answer.truncated === true && kept.length > 0;
            upstreamSource.value = answer.source ?? "";
        } catch (thrown) {
            if (mine !== ticket || request.signal.aborted) {
                return;
            }
            logger.warn("could not search upstream", viewKey, thrown);
            upstreamFailed.value = true;
        }
    }

    async function run(more: boolean): Promise<void> {
        cancelPending();
        if (!more) {
            abandon();
            hits.value = [];
            // All of them are statements about the answer being replaced, so they go with it.
            upstreamTruncated.value = false;
            upstreamFailed.value = false;
            upstreamSkipped.value = false;
            upstreamForbidden.value = false;
            upstreamSource.value = "";
        }

        const trimmed = term.value.trim();
        if (trimmed === "") {
            // Not a question. The API answers an empty one with nothing, and asking would cost a round
            // trip to be told so; the panel shows what it shows for `idle` instead.
            ticket += 1;
            abandon();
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
        if (more) {
            loadingMore.value = true;
        } else {
            status.value = "loading";
        }

        try {
            const request = { query: term.value, signal: controller.signal };
            if (!(await fromPlugin(mine, request))) {
                await fromPlatform(mine, request);
                if (!more) {
                    await fromUpstream(mine, request);
                }
            }
            if (mine !== ticket) {
                return;
            }
            status.value = "ready";
            error.value = undefined;
        } catch (thrown) {
            // An abort arrives here as an ordinary rejection — `ApiClient` turns every fetch failure
            // into an `ApiRequestError`, including `AbortError` — so the signal, not the error, is
            // what tells a cancellation apart from something that actually went wrong.
            if (mine !== ticket || controller.signal.aborted) {
                return;
            }
            logger.warn("a container search failed", viewKey, thrown);
            status.value = "error";
            error.value = thrown instanceof ApiRequestError ? thrown.message : "That search could not be run";
        } finally {
            if (inFlight === controller) {
                inFlight = undefined;
            }
            if (mine === ticket) {
                loadingMore.value = false;
            }
        }
    }

    const stop = watch([term, filters], () => {
        cancelPending();
        /**
         * Scheduling is *all* this does. It used to abandon the run in flight as well, on the
         * reasoning that the answer on its way is about a question that no longer exists — which is
         * true, and made the watcher able to kill a run that had not started when it was queued.
         *
         * Vue flushes a watcher on the microtask queue, so `term.value = x` followed by an immediate
         * run put the abandon *inside* that run's first `await`: the iterator was dropped after one
         * hit and the request was aborted, and what came back was the first result and nothing else.
         *
         * `run` abandons at its own start instead, where it can see which ticket it is superseding.
         * The cost is that a stale request lives for the length of the debounce, which is 180ms.
         */
        timer = setTimeout(() => {
            timer = undefined;
            void run(false);
        }, debounceMs);
    });

    // The results are replaced whenever the term is: a cursor left on row nine of a list that is now
    // two rows long would activate whatever happened to land there.
    const stopCursor = watch(hits, () => {
        cursor.value = -1;
    });

    return {
        viewKey,
        containerId,
        open: ref(false),
        term,
        filters,
        hits,
        status,
        error,
        hasMore,
        loadingMore,
        source,
        upstreamTruncated,
        upstreamFailed,
        upstreamSkipped,
        upstreamForbidden,
        upstreamSource,
        cursor,
        focusRequest,
        runNow(): Promise<void> {
            return run(false);
        },
        loadMore(): Promise<void> {
            if (!hasMore.value || loadingMore.value || status.value === "loading") {
                return Promise.resolve();
            }
            return run(true);
        },
        dispose(): void {
            stop();
            stopCursor();
            cancelPending();
            abandon();
            ticket += 1;
        }
    };
}

/**
 * Reactive in the map itself, so a pane re-renders when a view gains a panel it did not have.
 * Shallow: the entries hold refs of their own and a deep proxy would hand back a copy of each,
 * after which a disposer could no longer tell whether what it holds is what it registered.
 */
const panels = shallowReactive(new Map<string, ContainerSearchPanel>());

/**
 * This view's panel, created on first ask.
 *
 * A view whose **container changed underneath it** gets a new one: `setTabContainer` moves a tab's
 * subject (the agent's draft becoming a conversation, ADR 0052), and a scoped search that went on
 * asking about the container that used to be there would answer a question nobody is asking.
 */
export function containerSearchPanel(viewKey: string, containerId: string): ContainerSearchPanel {
    const existing = panels.get(viewKey);
    if (existing && existing.containerId === containerId) {
        return existing;
    }
    existing?.dispose();
    const panel = create(viewKey, containerId);
    panels.set(viewKey, panel);
    return panel;
}

/** The panel this view already has, or nothing. For anything that must not create one by asking. */
export function peekContainerSearchPanel(viewKey: string): ContainerSearchPanel | undefined {
    return panels.get(viewKey);
}

/** Opens it and asks for the caret. Idempotent except for the caret, which is the point. */
export function openContainerSearch(viewKey: string, containerId: string): ContainerSearchPanel {
    const panel = containerSearchPanel(viewKey, containerId);
    panel.open.value = true;
    panel.focusRequest.value += 1;
    return panel;
}

/**
 * What `Ctrl+F` does.
 *
 * Pressed with the panel closed it opens; pressed with the panel open it takes the caret back and
 * selects what is in the box, which is what every find bar does and what makes the chord usable as
 * "search for this other thing now". It does **not** toggle closed — `Escape` is how a find bar is
 * dismissed, and a chord that closed the thing you were about to type into would be a trap for anyone
 * who pressed it twice.
 */
export function toggleContainerSearch(viewKey: string, containerId: string): void {
    openContainerSearch(viewKey, containerId);
}

/** Closes it, keeping the term and the results for the next time it is opened. */
export function closeContainerSearch(viewKey: string): void {
    const panel = panels.get(viewKey);
    if (panel) {
        panel.open.value = false;
    }
}

/**
 * The edge was dragged. Narrower than {@link searchPanelCollapseAt} closes *this* panel rather than
 * resizing every one of them, which is the asymmetry the two pieces of state already describe:
 * the width is shared, being open is not.
 */
export function resizeContainerSearch(viewKey: string, width: number): void {
    if (width < searchPanelCollapseAt) {
        closeContainerSearch(viewKey);
        return;
    }
    const panel = panels.get(viewKey);
    if (panel) {
        panel.open.value = true;
    }
    searchPanelWidth.value = Math.round(Math.min(Math.max(width, searchPanelMinWidth), searchPanelMaxWidth));
}

/**
 * Drops the panels of views that are no longer open, disposing each.
 *
 * Called by the layout store beside `retainViews`, with the same set and the same keys — a panel is
 * keyed by the view key, so "still open" is the identical question. Kept as a separate call rather
 * than folded into `retainViews` because that module deliberately holds nothing that needs closing.
 */
export function retainContainerSearches(live: ReadonlySet<string>): void {
    for (const [key, panel] of [...panels]) {
        const root = key.split("/")[0] ?? "";
        if ((root.startsWith("tab:") || root.startsWith("pane:")) && !live.has(root)) {
            panel.dispose();
            panels.delete(key);
        }
    }
}

/** For tests, and for anything that wants to assert this does not grow without bound. */
export function containerSearchPanelCount(): number {
    return panels.size;
}

/** For tests: forget every panel, disposing what it held. */
export function resetContainerSearches(): void {
    for (const panel of panels.values()) {
        panel.dispose();
    }
    panels.clear();
}
