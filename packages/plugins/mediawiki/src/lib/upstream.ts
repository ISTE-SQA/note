import type { ContainerContext, ContainerSearchHit, ContainerSearchRequest } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { readPage } from "./config";

/**
 * Searching the wiki itself, past what has been mirrored (ADR 0062).
 *
 * A site's listing is a window — the `pages` most recently edited — and the text of a page arrives
 * only when somebody opens it (ADR 0023). So the platform's index holds the pages people have read,
 * and a real wiki has decades of pages below that line. MediaWiki's `list=search` reaches all of them
 * in one request, which makes this the cheapest of the three upstream searches and the one that adds
 * the most: a wiki is the mirror where "what is here" and "what exists" differ by the most.
 *
 * A hit that comes back is **not a container**. It has never been mirrored, so it has no id in this
 * instance and no place in the tree — which is why clicking one is a second call rather than an open.
 */

/** What a hit carries so that clicking it can fetch the page behind it. */
export interface UpstreamLocator {
    upstream: {
        /** Handed back to the service untouched. For a wiki: a page id and a title. */
        locator: unknown;
        upstreamId: string;
    };
}

/** Whether a locator names a hit that came from the wiki's own search rather than the mirror. */
export function isUpstream(locator: unknown): locator is UpstreamLocator {
    return typeof locator === "object" && locator !== null && "upstream" in locator;
}

/**
 * The page ids the index has **already** returned for this query.
 *
 * `list=search` answers about the wiki, not about Note, so the pages already mirrored here come back
 * alongside the ones that are not — and went on coming back as things to import after they had been
 * imported, because importing one changes nothing the next wiki search can see.
 */
async function alreadyMirrored(ctx: ContainerContext, request: ContainerSearchRequest): Promise<Set<number>> {
    const ids = request.already.filter((hit) => hit.type === "mediawiki-page").map((hit) => hit.containerId);
    if (ids.length === 0) {
        return new Set();
    }
    const containers = await ctx.containers.many([...new Set(ids)]).catch(() => new Map<string, Container>());
    const known = new Set<number>();
    for (const container of containers.values()) {
        const pageId = readPage(container).pageId;
        if (pageId) {
            known.add(pageId);
        }
    }
    return known;
}

/**
 * Asks the wiki, and turns what it says into rows.
 *
 * The signal is passed on, which is not a nicety: the panel debounces and aborts, and without it a
 * fast typist opens a search per keystroke against somebody else's wiki.
 */
export async function searchUpstream(
    ctx: ContainerContext,
    request: ContainerSearchRequest
): Promise<{ hits: ContainerSearchHit[]; truncated?: boolean; source?: string }> {
    // The scope, which is the container the panel is asking about (ADR 0059). A page names one scope
    // and it is itself, so this is the same id it has always been — said this way so a type that later
    // names two does not have to remember to change it here.
    const searched = request.scope || ctx.containerId;
    const [answer, mirrored] = await Promise.all([
        ctx.containers.searchUpstream(searched, request.query, {
            limit: request.limit,
            signal: request.signal
        }),
        alreadyMirrored(ctx, request)
    ]);
    return {
        hits: answer.hits
            .filter((hit) => {
                const pageId = ((hit.locator ?? {}) as { pageId?: unknown }).pageId;
                return typeof pageId !== "number" || !mirrored.has(pageId);
            })
            .map((hit) => ({
                // Prefixed, because this list also holds hits from the index and the two id spaces are
                // unrelated: a page id of `12` and a container of `12` must not collapse into one row.
                id: `upstream:${hit.id}`,
                /**
                 * The container the panel is attached to — the site.
                 *
                 * There is nothing else honest to put here (this page has no container yet) and it is
                 * the right fallback besides: a click that cannot mirror ends with the wiki open, which
                 * is where the page is.
                 */
                containerId: searched,
                type: "mediawiki-page",
                title: hit.title,
                snippet: hit.snippet,
                locator: { upstream: { locator: hit.locator, upstreamId: hit.id } } satisfies UpstreamLocator
            })),
        truncated: answer.truncated,
        // What the panel heads this half of the list with. The system's name rather than the host:
        // the reader is inside this wiki already and needs to know these results are somewhere else,
        // not what that somewhere is called in DNS.
        source: "the wiki"
    };
}

/**
 * Clicking an upstream hit: fetch the page, file it, and open it (ADR 0062).
 *
 * Opening it in a tab is the whole of showing it, which is what makes this the simplest of the three:
 * a wiki page is a page. There is no client to put it back inside — no mailbox, no conversation — so
 * a site declares no `openCapture` and this needs no navigator.
 *
 * `false` when the wiki no longer has it — deleted, or renamed since the search ran. The shell then
 * falls back to opening the container the hit named, which is the site.
 */
export async function revealUpstream(ctx: ContainerContext, locator: UpstreamLocator): Promise<boolean> {
    try {
        const containerId = await ctx.containers.mirror(
            ctx.containerId,
            locator.upstream.locator,
            locator.upstream.upstreamId
        );
        ctx.ui.open(containerId);
        return true;
    } catch {
        return false;
    }
}
