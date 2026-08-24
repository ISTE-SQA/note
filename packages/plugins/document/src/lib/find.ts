import type { ContainerContext, ContainerSearchHit, ContainerSearchRequest } from "@note/plugin-api";
import { snippetAround } from "@note/ui/lib/snippet";

/**
 * Finding inside one document (ADR 0059).
 *
 * This is the half of `Ctrl+F` the platform's index cannot answer. There is one `search_document` row
 * per container, so the most the index can say about a document is *that* it matched — once — when
 * what a person pressing `Ctrl+F` in a document wants to know is **where**, and how many.
 *
 * Matching is over the **markdown source**, not the rendered text, and that is deliberate rather than
 * lazy: the editor is CodeMirror bound to the source (ADR 0001), so an offset into the source is
 * something the editor can be told to scroll to. An offset into a projection would have to be mapped
 * back through the renderer, and there is no such map.
 *
 * The cost is that the source's own markup is searchable, so `##` finds every heading and a search
 * for `note` matches the `note` in a link target. That is how every source-mode find bar behaves, and
 * it is the honest consequence of the editor being over the source.
 */

/** Where a hit is, in the source. Handed back to `reveal` untouched. */
export interface SourceRange {
    from: number;
    to: number;
}

export function isSourceRange(locator: unknown): locator is SourceRange {
    const range = locator as SourceRange | undefined;
    return typeof range?.from === "number" && typeof range?.to === "number";
}

/**
 * Every occurrence of `query` in `source`, as hits.
 *
 * Plain, case-insensitive substring matching — not a regular expression and not the index's
 * `websearch_to_tsquery` grammar. A find bar inside one document is the one search in this product
 * where a person expects to type literal characters and find those characters, including the ones
 * that would be operators anywhere else.
 */
export function* findInSource(
    source: string,
    query: string,
    container: { id: string; type: string; title: string; icon?: string | null }
): Generator<ContainerSearchHit> {
    const needle = query.toLowerCase();
    if (needle === "") {
        return;
    }
    const haystack = source.toLowerCase();
    let at = haystack.indexOf(needle);
    let ordinal = 0;
    while (at !== -1) {
        const to = at + needle.length;
        ordinal += 1;
        yield {
            // The offset, not the ordinal: a list keyed by "the third match" changes identity when
            // somebody types a word above it, and the row under the keyboard's cursor moves.
            id: `${container.id}#${at}`,
            containerId: container.id,
            type: container.type,
            // A find-in-view hit is a place, so the row's heading is where it is rather than what the
            // container is called — the container's name is in the tab strip, on screen, already.
            title: `Match ${ordinal}`,
            icon: container.icon ?? null,
            snippet: snippetAround(source, at, to),
            locator: { from: at, to } satisfies SourceRange
        };
        // `to`, not `at + 1`: overlapping matches of the same word are one match to a reader.
        at = haystack.indexOf(needle, to);
    }
}

/**
 * The provider itself, given something that can read the document's current source.
 *
 * Async because {@link ContainerSearchRequest} is, and because reading the CRDT is; there is no
 * network here, so every hit is yielded in one pass and the panel simply stops pulling at its page.
 */
export async function* searchDocument(
    ctx: ContainerContext,
    request: ContainerSearchRequest,
    readSource: () => Promise<string>
): AsyncGenerator<ContainerSearchHit> {
    const source = await readSource();
    if (request.signal.aborted) {
        return;
    }
    const container = ctx.container.value;
    yield* findInSource(source, request.query, {
        id: ctx.containerId,
        type: container.type,
        title: container.title,
        icon: container.icon
    });
}
