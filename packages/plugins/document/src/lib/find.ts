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

/** Whether a locator names a range of the document's source. */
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
    container: { id: string; type: string; icon?: string | null }
): Generator<ContainerSearchHit> {
    const needle = query.toLowerCase();
    if (needle === "") {
        return;
    }
    const haystack = source.toLowerCase();
    let at = haystack.indexOf(needle);
    while (at !== -1) {
        const to = at + needle.length;
        yield {
            // The offset, not the ordinal: a list keyed by "the third match" changes identity when
            // somebody types a word above it, and the row under the keyboard's cursor moves.
            id: `${container.id}#${at}`,
            containerId: container.id,
            type: container.type,
            /**
             * **Nothing** (ADR 0059).
             *
             * A row's first line is where the hit is, and the rows in this list are all in the
             * document the reader is looking at — whose name is in the tab strip and whose path is the
             * panel it is sitting in. There is nothing left to say, so no line is drawn and the row is
             * the quoted text, which is the whole of what distinguishes one of these from another.
             *
             * It used to number them: "Match 1", "Match 2", "Match 3". That is a heading which tells
             * the reader that a list is a list — the panel's own summary already says how many there
             * are — while taking the space above the one thing on the row worth reading. A type that
             * *can* name a position should: the PDF says "Page 4", and a character offset into
             * markdown has no such name.
             */
            title: "",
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
    // Not the title: these hits are all inside the container the panel is attached to, and a row here
    // draws no name for it (ADR 0059).
    yield* findInSource(source, request.query, {
        id: ctx.containerId,
        type: container.type,
        icon: container.icon
    });
}
