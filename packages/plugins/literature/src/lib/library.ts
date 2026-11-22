import { formatAuthors, readSource, type SourceFields } from "./model.js";
import type { Container } from "@note/protocol";

/**
 * A library's rows: what a bibliography looks like when you are looking for something in it.
 *
 * Everything here is **pure and free**. A source keeps its whole record in `container.config`
 * (`model.ts`), so one listing of the library's children is the entire dataset — no request per row,
 * no body to read, no index to build. That is what lets the search box filter as you type and the sort
 * change without a round trip, and it is why this file has no `ctx` in it at all.
 */

export interface LibraryRow {
    container: Container;
    source: SourceFields;
    title: string;
    /** "Sutton, R. & Barto, A." — the authors as a citation prints them. */
    authors: string;
    year: string;
    /** The journal, the conference, the publisher: whichever this kind of entry has. */
    venue: string;
    /** Everything the search box looks at, folded once so filtering is a substring test. */
    haystack: string;
}

export type SortKey = "author" | "year" | "title" | "added";

/** What a library row draws for a source: its title, authors, year and venue, read from its fields. */
export function describeRow(container: Container): LibraryRow {
    const source = readSource(container.config, container.title);
    const fields = source.fields;
    const title = container.title || fields.title || "";
    const venue = fields.journal || fields.booktitle || fields.publisher || fields.school || fields.institution || "";
    return {
        container,
        source,
        title,
        authors: formatAuthors(fields.author ?? ""),
        year: fields.year ?? "",
        venue,
        // The raw author string as well as the formatted one: somebody searching for "Barto" should
        // find the paper whether or not the citation style abbreviated the given name away.
        //
        // The **DOI** is in here and is not on any row: it is never printed in a citation list, and it
        // is exactly the sort of thing somebody pastes into a search box having copied it from a
        // browser tab. Without it, pasting the identifier of a paper you own found nothing.
        haystack: [
            title,
            fields.author ?? "",
            venue,
            fields.year ?? "",
            source.citationKey,
            fields.keywords ?? "",
            fields.doi ?? ""
        ]
            .join(" ")
            .toLowerCase()
    };
}

/**
 * The search box, over what a bibliography is actually searched by.
 *
 * Every word has to match, and each of them anywhere: "barto 2018" is how a person narrows a library
 * down, and a single-substring match would find nothing for it. Deliberately not the abstract or the
 * comment — those are what the *platform's* search is for, which reads the body of every container and
 * ranks the answers; this one is a filter on a list that is already in front of you.
 *
 * Since ADR 0059 it is also what `Ctrl+F` in a library answers with (`find.ts`), so the box above the
 * list and the panel beside it agree by construction rather than by two implementations being kept in
 * step.
 */
export function matches(row: LibraryRow, query: string): boolean {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return words.every((word) => row.haystack.includes(word));
}

/** The surname the shelf is ordered by. Empty authors sort last rather than first. */
function sortableAuthor(row: LibraryRow): string {
    return row.authors.toLowerCase() || "￿";
}

export type SortDirection = "asc" | "desc";

/**
 * Which way round each field reads first, before anybody flips it: `year` and `added` newest first,
 * because "what is recent" is the question people ask of a date, and the source just imported is the
 * one about to be opened; the two alphabetical orders A to Z, because a shelf does.
 */
export const naturalDirection: Record<SortKey, SortDirection> = {
    author: "asc",
    year: "desc",
    title: "asc",
    added: "desc"
};

/**
 * Sorted the four ways a bibliography is read, either way round.
 *
 * Ties break on title, always ascending and whichever way the field is turned, so the order is total:
 * two papers from the same year by the same author must not swap places between two draws of the same
 * list, nor between "newest first" and "oldest first".
 */
export function sortRows(
    rows: LibraryRow[],
    key: SortKey,
    direction: SortDirection = naturalDirection[key]
): LibraryRow[] {
    const byTitle = (left: LibraryRow, right: LibraryRow): number => left.title.localeCompare(right.title);
    const field = (left: LibraryRow, right: LibraryRow): number => {
        switch (key) {
            case "author":
                return sortableAuthor(left).localeCompare(sortableAuthor(right));
            case "year":
                return (left.year || "").localeCompare(right.year || "");
            case "title":
                return byTitle(left, right);
            case "added":
                return Date.parse(left.container.createdAt) - Date.parse(right.container.createdAt);
        }
    };
    const sign = direction === "asc" ? 1 : -1;
    return [...rows].sort((left, right) => sign * field(left, right) || byTitle(left, right));
}

export interface TypeFacet {
    type: string;
    count: number;
}

/**
 * How many of each kind of entry there are, commonest first.
 *
 * The one facet worth drawing: a library is a mix of papers, books and reports, and "show me the
 * books" is a question its owner asks. Keywords would be the second, and are not here because BibTeX
 * keyword strings are free text — one library's `ml, rl` is another's `machine learning` — and a facet
 * built from them is a list of near-duplicates pretending to be a taxonomy.
 */
export function typeFacets(rows: LibraryRow[]): TypeFacet[] {
    const counts = new Map<string, number>();
    for (const row of rows) {
        const type = row.source.entryType || "misc";
        counts.set(type, (counts.get(type) ?? 0) + 1);
    }
    return [...counts]
        .map(([type, count]) => ({ type, count }))
        .sort((left, right) => right.count - left.count || left.type.localeCompare(right.type));
}
