import { describeRow, matches, sortRows, type LibraryRow } from "./library.js";
import { markWords } from "@note/ui/lib/snippet";
import type { ContainerSearchHit, ContainerSearchRequest } from "@note/plugin-api";

/**
 * Finding something on a shelf (ADR 0059).
 *
 * The one provider here that replaces the index's answer with a **better-shaped** one rather than a
 * different one. A library's entries are containers, so the index can find them — by the words in
 * their abstracts, ranked by a text search configuration that is right for prose. That is not how a
 * bibliography is searched. People search one by author and year (“barto 2018”), by the key they type
 * into a citation (`sutton2018reinforcement`), and by DOI — three things that are punctuation, single
 * tokens, or two words that must both match, and none of which prose ranking is good at.
 *
 * So this is the library's own filter, which already exists for the box above the list, answering
 * `Ctrl+F` as well: every word must match, each of them anywhere across author, year, venue, key and
 * keywords. The evidence goes in the snippet — the citation line with the matched words marked, plus
 * the DOI or the key when that is what matched — because "why is this row here" is a question a
 * field-aware search has to answer or it looks broken.
 */

/** The row a hit is, so the view can select it in place rather than opening a tab beside itself. */
export interface SourceLocator {
    sourceId: string;
}

/** Whether a locator names a source of the library. */
export function isSourceLocator(locator: unknown): locator is SourceLocator {
    return typeof (locator as SourceLocator | undefined)?.sourceId === "string";
}

/**
 * The citation line for a row, with the query's words marked, and the field that matched appended
 * when it is not on the line already.
 *
 * A DOI is not printed in a citation list and is exactly the sort of thing somebody pastes into a
 * search box; showing it only when it is what matched keeps the row short in the ordinary case and
 * explains itself in the odd one.
 */
export function evidenceFor(row: LibraryRow, words: readonly string[]): string {
    const parts = [row.authors, row.year, row.venue].filter(Boolean);
    const matched = (value: string): boolean =>
        Boolean(value) && words.some((word) => value.toLowerCase().includes(word));

    const doi = row.source.fields.doi ?? "";
    const key = row.source.citationKey;
    if (matched(doi)) {
        parts.push(doi);
    }
    if (matched(key) && !words.some((word) => row.title.toLowerCase().includes(word))) {
        parts.push(`@${key}`);
    }
    return markWords(parts.join(" · "), words);
}

/**
 * The library's rows that match, in the order the shelf is read.
 *
 * `author` rather than relevance: this is a bibliography, the list behind the panel is sorted the
 * same way, and a result list in a different order from the thing it is a view of is two answers to
 * one question.
 */
export function* findInLibrary(rows: readonly LibraryRow[], query: string): Generator<ContainerSearchHit> {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
        return;
    }
    for (const row of sortRows(
        rows.filter((row) => matches(row, query)),
        "author"
    )) {
        yield {
            // The source's own id: this hit **is** a container, so a click that cannot be revealed
            // still opens the right thing.
            id: row.container.id,
            containerId: row.container.id,
            type: row.container.type,
            title: row.title,
            icon: row.container.icon,
            snippet: evidenceFor(row, words),
            // No `path`: every row is in the library the panel is attached to, and a column
            // repeating its name on each one spends the space on what the tab strip already says.
            locator: { sourceId: row.container.id } satisfies SourceLocator
        };
    }
}

/** The provider, given something that can list the shelf. */
export async function* searchLibrary(
    request: ContainerSearchRequest,
    readShelf: () => Promise<readonly { id: string; type: string; title: string; icon?: string | null }[]>
): AsyncGenerator<ContainerSearchHit> {
    const containers = await readShelf();
    if (request.signal.aborted) {
        return;
    }
    const rows = containers
        .filter((container) => container.type === "literature")
        .map((container) => describeRow(container as never));
    yield* findInLibrary(rows, request.query);
}
