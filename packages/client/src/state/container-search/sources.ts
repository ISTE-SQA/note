import { ApiRequestError } from "@/lib/api";
import { describeFailure } from "@/lib/offline";
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import { containerInstance } from "@/state/container-instances";
import { ensureInstanceSettings, instanceSettings } from "@/state/instance";
import { toSearchQuery } from "@/state/search";
import type { PanelState, RunningSection } from "@/state/container-search";
import type { SearchHit } from "@note/protocol";
import type { ContainerSearchHit } from "@note/plugin-api";

/**
 * Where one section's hits come from (ADR 0059, ADR 0062): the plugin's own provider for a scope it
 * claimed, the platform's index otherwise, and then the upstream for a scope declared `upstream` —
 * with the notes that say why the upstream was not asked.
 *
 * A module of its own because the three sources are one fork with one contract — {@link fill} pages a
 * section and never throws — while `state/container-search.ts` owns the panels, their runs and the
 * registry, and only ever calls `fill`.
 */

/** Hits per page, for every source. The API caps its own at 50. */
const pageSize = 20;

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
export async function fill(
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
