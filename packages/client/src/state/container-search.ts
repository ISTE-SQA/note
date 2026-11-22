import { ApiRequestError } from "@/lib/api";
import { describeFailure } from "@/lib/offline";
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import { containerInstance } from "@/state/container-instances";
import { ensureInstanceSettings, instanceSettings } from "@/state/instance";
import { toSearchQuery } from "@/state/search";
import type { SearchHit } from "@note/protocol";
import type { ContainerSearchHit, SearchScope } from "@note/plugin-api";
import { useLocalStorage, type RemovableRef } from "@vueuse/core";
import {
    computed,
    reactive,
    ref,
    shallowReactive,
    shallowRef,
    watch,
    type ComputedRef,
    type Ref,
    type ShallowRef
} from "vue";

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
 * ## A search is a list of questions (ADR 0059)
 *
 * The type mounted in the view says **which containers** to ask about, nearest first
 * (`ContainerTypeImpl.searchContext`), and each one is a {@link ContainerSearchSection}: its own
 * request, its own paging, its own heading. Mail answers with the mail on screen, then the folder,
 * then the account; a chat server with the open room and then the server; everything else says nothing
 * and gets one scope — the panel's own container, with no heading over it — which is exactly what this
 * panel was before scopes existed.
 *
 * Each scope is answered by whichever of three sources is right **for that scope**, which is the
 * fork that used to be made once for the whole panel:
 *
 * - **the plugin**, for a scope it declared `answeredHere` — the mail it has drawn, the page it is
 *   rendering — where it can point at the places and the index can only say the container matched;
 * - **the platform**, otherwise — `GET /api/search?container=…`, which walks that subtree server-side;
 * - **the upstream**, for a scope declared `upstream`, scoped to that container rather than to the
 *   panel's, so "the open room, then the whole server" reaches past the mirror in the same order.
 *
 * Sections **overlap by construction** — the open mail is in the folder is in the account — and the
 * nearer one keeps the hit. See {@link visibleHits}.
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

/** Hits per page, for every source. The API caps its own at 50. */
const pageSize = 20;

/**
 * How many scopes a type may name, past which the rest are dropped.
 *
 * Every scope is a request, so a type that answered with every folder in an account would turn one
 * keystroke into forty. Three is the useful depth — the thing on screen, what holds it, and everything
 * — and the cap is a number here rather than a rule in a manifest test because the failure is a slow
 * panel rather than a wrong one.
 */
const maxScopes = 4;

/**
 * Long enough that a fast typist causes one search rather than eight, short enough that the list
 * feels like it is following the keyboard. `state/search.ts` picked it for the palette; the abort on
 * every change is what makes the shorter end of the range affordable, and that is true here too.
 */
const debounceMs = 180;

export type ContainerSearchStatus = "idle" | "loading" | "ready" | "error";

/**
 * What a panel can narrow by, beside the containers it is asking about.
 *
 * A subset of the palette's {@link import("./search").SearchFilters} rather than the whole of it, and
 * the same shape so that one component draws both.
 */
export interface ContainerSearchFilters {
    /** Container types to keep. Empty means every type beneath this container. */
    types: string[];
    /**
     * `yyyy-mm-dd`, as the date inputs produce it. Widened to a whole day on the way out.
     *
     * Two ranges: when a thing last changed, and when it was made — both about the thing itself and
     * not about when this instance copied it (ADR 0184).
     */
    from?: string;
    to?: string;
    createdFrom?: string;
    createdTo?: string;
}

/** Which source answered a section. The panel says so when it is the plugin, because the rules differ. */
export type ContainerSearchSource = "platform" | "plugin";

/**
 * A {@link SearchScope} with the two optional claims decided, so nothing downstream has to ask twice.
 *
 * `answeredHere` and `upstream` are narrowed against what the mounted instance can actually do: a type
 * that claims a scope it has no `search` for would otherwise produce a section nobody ever fills.
 */
export interface ResolvedScope extends SearchScope {
    answeredHere: boolean;
    upstream: boolean;
}

/**
 * One scope's answer: a section of the list, with its own paging and its own notes.
 *
 * Separate refs rather than one object because they are written at different moments by different
 * sources — the platform's page, then the upstream's appendix — and a list that is drawn as it arrives
 * has to re-render on each of them.
 */
export interface ContainerSearchSection {
    readonly scope: ResolvedScope;
    /**
     * What this section shows, **after the nearer sections have taken theirs**.
     *
     * A computed rather than the raw answer: which hits belong to this section depends on what the
     * sections above it received, and those arrive in whatever order the network hands them back. See
     * {@link visibleHits}.
     */
    readonly hits: Ref<ContainerSearchHit[]>;
    readonly hasMore: Ref<boolean>;
    readonly loadingMore: Ref<boolean>;
    readonly source: Ref<ContainerSearchSource>;
    /**
     * This one scope could not be answered. The other sections stand.
     *
     * Per section rather than per panel because they are separate questions: a mail server that has
     * gone away must not take the folder's results off the screen with it.
     */
    readonly error: Ref<string | undefined>;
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
     * Distinct from {@link error}, which means this section has nothing: here it has the index's answer
     * and is missing the other half, and a reader who is not told that will read "nothing else matches".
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
     * Whether the upstream was not asked because **this instance does not do that** (ADR 0062).
     *
     * A third reason distinct from the other two, and the only one that is nobody's fault: the server
     * is fine, the query travels perfectly well, and an administrator has decided that searches stay
     * on this machine. Said rather than swallowed because a mirror whose upstream is never searched
     * answers a strict subset of what it holds, and a reader who has not been told that reads the
     * short list as the whole list.
     */
    readonly upstreamForbidden: Ref<boolean>;
    /**
     * What the upstream half of this section is called — "Rocket.Chat", "the mail server".
     *
     * Empty when the provider did not say, and the panel then falls back to naming it by what it is
     * rather than by what it is called.
     */
    readonly upstreamSource: Ref<string>;
    /** Appends this section's next page. Resolves immediately when one is already on its way. */
    loadMore(): Promise<void>;
}

export interface ContainerSearchPanel {
    readonly viewKey: string;
    /** The container this panel is attached to, which is whatever its view is showing. */
    readonly containerId: string;
    readonly open: Ref<boolean>;
    readonly term: Ref<string>;
    /**
     * The same filters the palette has, minus the one this panel *is* (ADR 0059).
     *
     * `containerId` is deliberately absent: every section is already scoped to a container, and a
     * second "inside" would be a filter whose value is the answer to a question nobody asked twice.
     * What is left is type and date, which narrow a big subtree — a mail account with four thousand
     * mails under it — and which the platform's index answers for free. They narrow the sections the
     * index answers; a section the plugin answers is a set of places inside one container and has
     * neither a type to filter nor an `updatedAt` of its own.
     *
     * Reactive and mutated in place, as the palette's are, and watched: changing one re-runs the
     * search through the same debounce as typing.
     */
    readonly filters: ContainerSearchFilters;
    /** The scopes this run is asking about, in the order the type named them. */
    readonly sections: Ref<ContainerSearchSection[]>;
    /** Every section's hits, in section order — what the keyboard walks and what `activate` indexes. */
    readonly hits: Ref<ContainerSearchHit[]>;
    readonly status: Ref<ContainerSearchStatus>;
    /** Set only when **every** section failed; one section's failure is that section's to report. */
    readonly error: Ref<string | undefined>;
    readonly hasMore: Ref<boolean>;
    readonly loadingMore: Ref<boolean>;
    /** What answered the first section — what the panel labels itself with. */
    readonly source: Ref<ContainerSearchSource>;
    /** Any section's, for a panel that wants one sentence about the upstream rather than three. */
    readonly upstreamTruncated: Ref<boolean>;
    readonly upstreamFailed: Ref<boolean>;
    readonly upstreamSkipped: Ref<boolean>;
    readonly upstreamForbidden: Ref<boolean>;
    readonly upstreamSource: Ref<string>;
    /** Which hit the keyboard is on, across the flattened list; `-1` for none. */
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
    /**
     * Appends a page, for the scroller's sentinel.
     *
     * The **last** section that has more, not the first: the sentinel is at the bottom of the list, and
     * filling a section further up would insert rows above what the reader is looking at.
     */
    loadMore(): Promise<void>;
    /** Stops the watchers and abandons whatever is in flight. */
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

/**
 * Which containers this view's search should ask about, and who answers each (ADR 0059).
 *
 * Asked of the mounted instance at the start of every run, and by the panel component for the one
 * question it needs the answer to before there is a run — whether the filters are worth drawing.
 *
 * **A type that says nothing gets exactly what it had**: one scope, this container, answered by its
 * own `search` if it has one and by the index otherwise, with the upstream asked only in the second
 * case — which is the `if (!fromPlugin) { fromPlatform; fromUpstream }` this replaced, written as data.
 *
 * A declared scope may be **both** claimed and upstream, and the wiki page is exactly that: the plugin
 * finds the words in the page it has drawn, and the wiki itself is asked about everything else.
 */
export function resolveScopes(viewKey: string, containerId: string): ResolvedScope[] {
    const instance = containerInstance(viewKey);
    const canSearch = instance?.impl.search !== undefined;
    const canReachUpstream = instance?.impl.searchUpstream !== undefined;

    let declared: SearchScope[] | undefined;
    try {
        declared = instance?.impl.searchContext?.(instance.ctx) ?? undefined;
    } catch (thrown) {
        // A type that throws while saying where to look must not take `Ctrl+F` down with it; the
        // default below is a working panel.
        logger.warn("a container type failed to say where to search", viewKey, thrown);
    }

    const named = (declared ?? []).filter((scope) => typeof scope.containerId === "string" && scope.containerId !== "");
    if (named.length === 0) {
        return [
            {
                containerId,
                label: "",
                answeredHere: canSearch,
                // Only when the plugin is *not* answering, which is what the old branch did: a type
                // that has replaced the index is taken to have said everything it wants to say.
                upstream: canReachUpstream && !canSearch
            }
        ];
    }
    return named.slice(0, maxScopes).map((scope) => ({
        ...scope,
        answeredHere: scope.answeredHere === true && canSearch,
        upstream: scope.upstream === true && canReachUpstream
    }));
}

/**
 * What each section shows once the nearer ones have taken theirs (ADR 0059).
 *
 * Nested scopes overlap by construction — a hit inside the open mail is inside the folder and inside
 * the account — so the same container comes back in two or three answers, and the **nearer section
 * keeps it**. Two keys, because a section may hold either shape of hit:
 *
 * - **the hit's own id**, which is what a place inside a container is distinguished by;
 * - **the container**, claimed once a section is through, so a section listing five places inside a
 *   mail stops a later section listing that mail again as a row saying "this matched".
 *
 * Claimed *after* the whole section is filtered rather than hit by hit, because within one section
 * several places share a container and each of them is a row worth having.
 *
 * A section that found something inside what it was asked about **also claims that container** for the
 * sections below it, which is `claim`. It is not always the same as its hits' own ids: a conversation's
 * places are places in its *messages*, so without this the folder below lists the conversation again,
 * as one row saying it matched, under the five rows that say where.
 *
 * A pure function of what has arrived, rather than a decision made when it arrives: the sections are
 * asked in parallel and answer in whatever order the network chooses, and the order of the list must
 * not depend on that.
 */
export function visibleHits(
    received: readonly { hits: readonly ContainerSearchHit[]; claim?: string }[]
): ContainerSearchHit[][] {
    const takenHits = new Set<string>();
    const takenContainers = new Set<string>();
    return received.map((section) => {
        const kept = section.hits.filter((hit) => !takenHits.has(hit.id) && !takenContainers.has(hit.containerId));
        for (const hit of kept) {
            takenHits.add(hit.id);
            takenContainers.add(hit.containerId);
        }
        if (kept.length > 0 && section.claim) {
            takenContainers.add(section.claim);
        }
        return kept;
    });
}

/** A section, plus what only the runner touches. */
interface RunningSection extends ContainerSearchSection {
    /** Everything this scope answered, before the nearer sections took theirs. */
    readonly received: Ref<ContainerSearchHit[]>;
    /**
     * How many rows the platform has handed over, which is what the next page's `offset` is.
     *
     * Not `hits.length`, and not `received.length` either once a filter has been applied to an
     * upstream answer: an offset counted from what survived would ask the server to skip a number it
     * knows nothing about, and pages would overlap.
     */
    taken: number;
    /**
     * The plugin's iterator, held open between pages.
     *
     * A provider is an `AsyncIterable` so that the first hit need not wait for the last; asking for
     * page two by iterating from the beginning again would throw that away and make a mirror re-ask
     * its upstream for everything it had already sent.
     */
    pulling?: AsyncIterator<ContainerSearchHit>;
}

/**
 * The refs one panel is made of, shared by the runner and the sources below. `ticket` lives here
 * because every source compares against it after each `await`.
 */
interface PanelState {
    readonly viewKey: string;
    readonly containerId: string;
    readonly term: Ref<string>;
    readonly filters: ContainerSearchFilters;
    readonly sections: ShallowRef<RunningSection[]>;
    readonly status: Ref<ContainerSearchStatus>;
    readonly cursor: Ref<number>;
    readonly focusRequest: Ref<number>;
    readonly open: Ref<boolean>;
    /** Every section's own answer, recomputed as any of them arrives. See {@link visibleHits}. */
    readonly visible: ComputedRef<ContainerSearchHit[][]>;
    readonly hits: ComputedRef<ContainerSearchHit[]>;
    /**
     * Every run takes a ticket. `AbortController` stops the requests, but a rejected fetch and an
     * abandoned iterator both still resolve through a microtask or two, so the ticket is what
     * guarantees a superseded answer can never be written into a section.
     */
    ticket: number;
}

/** Creates a panel's refs and its two derived lists, in the order the panel always created them. */
function createPanelState(viewKey: string, containerId: string): PanelState {
    const term = ref("");
    const filters = reactive<ContainerSearchFilters>({ types: [] });
    const sections = shallowRef<RunningSection[]>([]);
    const status = ref<ContainerSearchStatus>("idle");
    const cursor = ref(-1);
    const focusRequest = ref(0);
    const open = ref(false);

    const visible = computed(() =>
        visibleHits(
            sections.value.map((section) => ({
                hits: section.received.value,
                // Only a scope the plugin answered: the index's rows *are* containers, and a section
                // of them says nothing about the container it was asked about.
                ...(section.scope.answeredHere ? { claim: section.scope.containerId } : {})
            }))
        )
    );
    const hits = computed(() => visible.value.flat());
    return {
        viewKey,
        containerId,
        term,
        filters,
        sections,
        status,
        cursor,
        focusRequest,
        open,
        visible,
        hits,
        ticket: 0
    };
}

/**
 * The scope's own provider, when it claimed the scope (ADR 0059).
 *
 * `false` when there is nothing to ask after all — the instance unmounted between the scopes being
 * resolved and this being reached — and the caller then falls back to the index, which is a
 * narrower answer than the plugin's and a much better one than an empty section.
 */
async function fromPlugin(
    state: PanelState,
    mine: number,
    section: RunningSection,
    signal: AbortSignal
): Promise<boolean> {
    const instance = containerInstance(state.viewKey);
    if (!instance?.impl.search) {
        return false;
    }
    section.source.value = "plugin";
    section.pulling ??= instance.impl
        .search(instance.ctx, {
            query: state.term.value,
            scope: section.scope.containerId,
            signal,
            limit: pageSize,
            already: []
        })
        [Symbol.asyncIterator]();

    let pulled = 0;
    while (pulled < pageSize) {
        const next = await section.pulling.next();
        if (mine !== state.ticket) {
            return true;
        }
        if (next.done) {
            section.pulling = undefined;
            break;
        }
        pulled += 1;
        // Written through on every hit, not at the end of the page: streaming is the whole reason
        // this is an iterable, and a list that only appears once it is complete has thrown the
        // benefit away.
        section.received.value = [...section.received.value, next.value];
        section.taken += 1;
    }
    section.hasMore.value = section.pulling !== undefined;
    return true;
}

/** One page of the index's answer for a section, `GET /api/search` scoped to its container. */
async function fromPlatform(
    state: PanelState,
    mine: number,
    section: RunningSection,
    signal: AbortSignal
): Promise<void> {
    const { filters } = state;
    section.source.value = "platform";
    const query = toSearchQuery(
        state.term.value.trim(),
        {
            // The filter that is never cleared: the API answers `container` with a recursive walk
            // of the subtree (`SearchService.subtreeFilter`), which is the whole of what makes a
            // section scoped. The rest are the reader's.
            containerId: section.scope.containerId,
            types: filters.types,
            ...(filters.from ? { from: filters.from } : {}),
            ...(filters.to ? { to: filters.to } : {}),
            ...(filters.createdFrom ? { createdFrom: filters.createdFrom } : {}),
            ...(filters.createdTo ? { createdTo: filters.createdTo } : {})
        },
        { limit: pageSize, offset: section.taken }
    );
    const response = await api.search(query, signal);
    if (mine !== state.ticket) {
        return;
    }
    // Counted before the filter below, because it is the server's own offset: `container` answers
    // with the subtree **and its root**, and a page of twenty that arrives as nineteen rows is
    // still twenty rows the next page must skip.
    section.taken += response.hits.length;
    /**
     * **The container this section is about is not a result in it.**
     *
     * The subtree filter includes the root, so a room whose own name matched came back inside its
     * own section: a heading reading "Rollback plan for 4.2" over a row reading "Rollback plan for
     * 4.2", which is the panel answering a question with the question. Only the index's half needs
     * this — a provider answering for a scope yields *places* in it, which is the whole point of
     * that section, and an upstream hit names the searched container because the thing it found
     * has no container here at all.
     */
    const rows = response.hits.filter((hit) => hit.containerId !== section.scope.containerId).map(fromIndex);
    section.received.value = [...section.received.value, ...rows];
    section.hasMore.value = response.hasMore;
}

/**
 * And then whatever the *upstream* of this scope has that this instance does not (ADR 0062).
 *
 * After the section's own page rather than instead of it, and appended rather than merged: the two
 * are ranked by different things, by different software, and there is no combined ordering that
 * means anything.
 *
 * **First page only.** Upstream paging is somebody else's idea of a page and there is nothing to
 * line it up with — asking again on "load more" would repeat the same hits under the local ones.
 *
 * **A failure here does not fail the section.** The mail server is unreachable, a token expired,
 * the request timed out; the local answer is on screen and still correct. It is logged and the list
 * stands, which is the whole reason this runs separately.
 */
async function fromUpstream(
    state: PanelState,
    mine: number,
    section: RunningSection,
    signal: AbortSignal
): Promise<void> {
    const instance = containerInstance(state.viewKey);
    if (!instance?.impl.searchUpstream) {
        return;
    }
    if (!(await upstreamAllowed(state, mine, section, signal))) {
        return;
    }
    const { filters } = state;
    try {
        const answer = await instance.impl.searchUpstream(instance.ctx, {
            query: state.term.value,
            scope: section.scope.containerId,
            signal,
            limit: pageSize,
            // What every section has already said, so the upstream does not say it again. See
            // `ContainerSearchRequest.already`: without it a mirrored message is listed twice, and
            // listed as un-imported for ever, because importing it changes nothing the next
            // search can see.
            already: state.hits.value
        });
        if (mine !== state.ticket) {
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
        section.received.value = [...section.received.value, ...kept];
        section.upstreamTruncated.value = answer.truncated === true && kept.length > 0;
        section.upstreamSource.value = answer.source ?? "";
    } catch (thrown) {
        if (mine !== state.ticket || signal.aborted) {
            return;
        }
        logger.warn("could not search upstream", state.viewKey, section.scope.containerId, thrown);
        section.upstreamFailed.value = true;
    }
}

/**
 * Whether the upstream may be asked for this run at all; when it may not, the section's note that
 * says why is set here. False too when the run was superseded while the settings loaded.
 */
async function upstreamAllowed(
    state: PanelState,
    mine: number,
    section: RunningSection,
    signal: AbortSignal
): Promise<boolean> {
    /**
     * **This instance may not reach out at all** (ADR 0062).
     *
     * Checked before the type filter and before the date one because it is a different kind of
     * answer: those are about this query, this is about the deployment. The platform refuses the
     * call regardless — the gate is `UpstreamSearchService`, not this — but a client that asks
     * anyway gets a 403, and a 403 arrives here as `upstreamFailed`, which says "could not reach
     * the mail server". That sentence is false and the reader would act on it, so the shell has to
     * know the policy rather than infer it from an error.
     */
    await ensureInstanceSettings();
    if (mine !== state.ticket || signal.aborted) {
        return false;
    }
    if (!instanceSettings.value.upstreamSearch) {
        section.upstreamForbidden.value = true;
        return false;
    }
    /**
     * A **date** filter is one this door has nowhere to put, so the upstream is not asked.
     *
     * Since ADR 0184 the filter is no longer a statement about this instance: it narrows by the
     * date a thing has *where it came from*, which is exactly the date an upstream knows and
     * several of them can search by. What is missing is the way to say so — `searchUpstream` takes
     * a query and a scope and has no range in it, and a plugin given one would have to translate
     * it into its own server's syntax.
     *
     * Until that exists, asking anyway and appending whatever came back would put rows in the list
     * that the filter says should not be there, which is the failure a filter exists to prevent.
     * So the panel says it did not ask rather than quietly returning less.
     */
    const { filters } = state;
    if (filters.from || filters.to || filters.createdFrom || filters.createdTo) {
        section.upstreamSkipped.value = true;
        return false;
    }
    return true;
}

/** One scope's page, from whichever source owns it. Never throws: a section reports its own failure. */
async function fill(
    state: PanelState,
    mine: number,
    section: RunningSection,
    signal: AbortSignal,
    appending: boolean
): Promise<void> {
    try {
        if (!section.scope.answeredHere || !(await fromPlugin(state, mine, section, signal))) {
            await fromPlatform(state, mine, section, signal);
        }
        if (!appending && section.scope.upstream) {
            await fromUpstream(state, mine, section, signal);
        }
        if (mine === state.ticket) {
            section.error.value = undefined;
        }
    } catch (thrown) {
        // An abort arrives here as an ordinary rejection — `ApiClient` turns every fetch failure
        // into an `ApiRequestError`, including `AbortError` — so the signal, not the error, is
        // what tells a cancellation apart from something that actually went wrong.
        if (mine !== state.ticket || signal.aborted) {
            return;
        }
        logger.warn("a container search failed", state.viewKey, section.scope.containerId, thrown);
        // The offline sentence when there is one — a search with no server is one of the three
        // things `store/offline.ts` distinguishes, and "Request failed with 503" was all of them.
        const offline = describeFailure(thrown);
        section.error.value = offline
            ? offline.headline
            : thrown instanceof ApiRequestError
              ? thrown.message
              : "That search could not be run";
    }
}

/**
 * One section of a fresh run, its refs created in the order the runner always created them. Its index
 * is where it will sit in `sections`, which is why the runner pushes each one before building the next;
 * `more` is the runner's pager, which `loadMore` calls once the section has more and nothing is loading.
 */
function buildSection(
    state: PanelState,
    scope: ResolvedScope,
    more: (section: RunningSection) => Promise<void>
): RunningSection {
    const { sections, status } = state;
    const received = shallowRef<ContainerSearchHit[]>([]);
    const index = sections.value.length;
    const section: RunningSection = {
        scope,
        received,
        taken: 0,
        hits: computed(() => state.visible.value[index] ?? []),
        hasMore: ref(false),
        loadingMore: ref(false),
        source: ref<ContainerSearchSource>(scope.answeredHere ? "plugin" : "platform"),
        error: ref<string | undefined>(undefined),
        upstreamTruncated: ref(false),
        upstreamFailed: ref(false),
        upstreamSkipped: ref(false),
        upstreamForbidden: ref(false),
        upstreamSource: ref(""),
        loadMore(): Promise<void> {
            if (!section.hasMore.value || section.loadingMore.value || status.value === "loading") {
                return Promise.resolve();
            }
            return more(section);
        }
    };
    return section;
}

/** One more page of one section, without disturbing the others. */
async function loadSectionPage(state: PanelState, section: RunningSection): Promise<void> {
    const controller = new AbortController();
    const mine = state.ticket;
    section.loadingMore.value = true;
    try {
        await fill(state, mine, section, controller.signal, true);
    } finally {
        if (mine === state.ticket) {
            section.loadingMore.value = false;
        }
    }
}

/** A fresh run's sections, one per scope the view resolves to, built in order and published in `sections`. */
function publishSections(state: PanelState): RunningSection[] {
    const { sections } = state;
    const built: RunningSection[] = [];
    sections.value = built;
    for (const scope of resolveScopes(state.viewKey, state.containerId)) {
        built.push(buildSection(state, scope, (section) => loadSectionPage(state, section)));
    }
    // Assigned again so that the shallow ref publishes the filled array rather than the empty one
    // `build` counted its index against.
    sections.value = [...built];
    return built;
}

/** What runs a panel's searches: the debounce timer, the request in flight, and the sections' paging. */
interface PanelRunner {
    /** A fresh run: new scopes, new sections, every one of them asked at once. */
    run(): Promise<void>;
    /** Stops the requests and iterators in flight. */
    abandon(): void;
    /** Clears a scheduled run that has not started. */
    cancelPending(): void;
    /** Schedules a run after the debounce. */
    schedule(): void;
}

/** Builds the runner over one panel's state. */
function createRunner(state: PanelState): PanelRunner {
    const { sections, status } = state;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight: AbortController | undefined;

    function abandon(): void {
        inFlight?.abort();
        inFlight = undefined;
        for (const section of sections.value) {
            // `return()` is how an `async *` is told to run its `finally` — a provider holding a socket
            // or a cursor gets to close it rather than being dropped mid-yield.
            void section.pulling?.return?.(undefined).catch(() => undefined);
            section.pulling = undefined;
        }
    }

    function cancelPending(): void {
        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }
    }

    async function run(): Promise<void> {
        cancelPending();
        abandon();
        const trimmed = state.term.value.trim();
        if (trimmed === "") {
            // Not a question. The API answers an empty one with nothing, and asking would cost a round
            // trip to be told so; the panel shows what it shows for `idle` instead.
            state.ticket += 1;
            sections.value = [];
            status.value = "idle";
            return;
        }

        const controller = new AbortController();
        inFlight = controller;
        const mine = (state.ticket += 1);
        status.value = "loading";

        const built = publishSections(state);

        /**
         * All at once, and the order of the list does not depend on the order they answer in: which
         * hits a section keeps is recomputed from every section's raw answer whenever any of them
         * changes ({@link visibleHits}).
         */
        await Promise.all(built.map((section) => fill(state, mine, section, controller.signal, false)));
        if (mine !== state.ticket) {
            return;
        }
        status.value = "ready";
        if (inFlight === controller) {
            inFlight = undefined;
        }
    }

    function schedule(): void {
        timer = setTimeout(() => {
            timer = undefined;
            void run();
        }, debounceMs);
    }

    return { run, abandon, cancelPending, schedule };
}

/**
 * Tells the view to paint what is listed, and to stop painting when there is nothing (ADR 0059).
 *
 * Only the hits the **plugin** produced: the index's rows name other containers, which are not on
 * screen and have nothing to highlight. Wrapped, because a type that throws while marking must not
 * stop the panel from listing.
 */
function mark(state: PanelState): void {
    const instance = containerInstance(state.viewKey);
    if (!instance?.impl.markHits) {
        return;
    }
    const mine = state.open.value
        ? state.sections.value.flatMap((section, index) =>
              section.source.value === "plugin" ? (state.visible.value[index] ?? []) : []
          )
        : [];
    const under = state.cursor.value >= 0 ? state.hits.value[state.cursor.value] : undefined;
    try {
        instance.impl.markHits(instance.ctx, {
            query: state.term.value,
            hits: mine,
            active: under && mine.includes(under) ? under.id : undefined
        });
    } catch (thrown) {
        logger.warn("a container type failed to mark its hits", state.viewKey, thrown);
    }
}

type PanelSummary = Pick<ContainerSearchPanel, "hasMore" | "loadingMore" | "source" | "error">;

/** The panel-wide paging, source and error, read from its sections; created in that order. */
function createPanelSummary(sections: ShallowRef<RunningSection[]>): PanelSummary {
    const hasMore = computed(() => sections.value.some((section) => section.hasMore.value));
    const loadingMore = computed(() => sections.value.some((section) => section.loadingMore.value));
    const source = computed<ContainerSearchSource>(() => sections.value[0]?.source.value ?? "platform");
    const error = computed(() => {
        const all = sections.value;
        // One section failing is that section's note; the panel says it has nothing only when nothing
        // is what it has.
        return all.length > 0 && all.every((section) => section.error.value !== undefined)
            ? all[0]!.error.value
            : undefined;
    });
    return { hasMore, loadingMore, source, error };
}

type UpstreamSummary = Pick<
    ContainerSearchPanel,
    "upstreamTruncated" | "upstreamFailed" | "upstreamSkipped" | "upstreamForbidden" | "upstreamSource"
>;

/** The upstream flags as any section reports them, and the first section's upstream name. */
function createUpstreamSummary(sections: ShallowRef<RunningSection[]>): UpstreamSummary {
    const anySection = (read: (section: RunningSection) => boolean): boolean => sections.value.some(read);
    return {
        upstreamTruncated: computed(() => anySection((section) => section.upstreamTruncated.value)),
        upstreamFailed: computed(() => anySection((section) => section.upstreamFailed.value)),
        upstreamSkipped: computed(() => anySection((section) => section.upstreamSkipped.value)),
        upstreamForbidden: computed(() => anySection((section) => section.upstreamForbidden.value)),
        upstreamSource: computed(
            () => sections.value.find((section) => section.upstreamSource.value !== "")?.upstreamSource.value ?? ""
        )
    };
}

/** The panel's `loadMore`: the bottom section's next page, unless a fresh run is loading. */
function loadMoreAtBottom(state: PanelState): Promise<void> {
    const { sections, status } = state;
    if (status.value === "loading") {
        return Promise.resolve();
    }
    // The **last** section, not the first with more: the sentinel is at the bottom of the
    // list, and filling a section above it would push what the reader is looking at down the
    // screen. An earlier section asks for its own next page with a button of its own.
    const last = sections.value[sections.value.length - 1];
    return last ? last.loadMore() : Promise.resolve();
}

/** One view's panel: its state, its runner, and the three watchers that drive them. */
function create(viewKey: string, containerId: string): ContainerSearchPanel {
    const state = createPanelState(viewKey, containerId);
    const { term, filters, sections, status, cursor, focusRequest, open, hits } = state;
    const { hasMore, loadingMore, source, error } = createPanelSummary(sections);

    const runner = createRunner(state);

    const stop = watch([term, filters], () => {
        runner.cancelPending();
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
        runner.schedule();
    });

    // The results are replaced whenever the term is: a cursor left on row nine of a list that is now
    // two rows long would activate whatever happened to land there.
    const stopCursor = watch(hits, () => {
        cursor.value = -1;
    });

    /**
     * The highlight follows the list and the keyboard, and goes when the panel closes.
     *
     * Closing keeps the term and the results — a find bar you come back to — but a page still lit up
     * behind a panel that is not there reads as the view having been changed by the search.
     */
    const stopMarks = watch([hits, cursor, open], () => mark(state), { flush: "post" });

    return {
        viewKey,
        containerId,
        open,
        term,
        filters,
        sections,
        hits,
        status,
        error,
        hasMore,
        loadingMore,
        source,
        ...createUpstreamSummary(sections),
        cursor,
        focusRequest,
        runNow(): Promise<void> {
            return runner.run();
        },
        loadMore(): Promise<void> {
            return loadMoreAtBottom(state);
        },
        dispose(): void {
            stop();
            stopCursor();
            stopMarks();
            runner.cancelPending();
            runner.abandon();
            state.ticket += 1;
            sections.value = [];
            mark(state);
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
