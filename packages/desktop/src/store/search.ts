import {
    escapeHtmlSql,
    excerptTitleSql,
    fuzzyCandidate,
    fuzzyMatchSql,
    fuzzyThreshold,
    groupSearchPaths,
    nameContainsPattern,
    nameContainsSql,
    nameTierSql,
    parseSearchWords,
    rankOrderSql,
    rankSql,
    searchHitFromRow,
    searchMatchSql,
    searchTextConfig,
    snippetSql,
    type SearchPathEntry,
    type SearchWords
} from "@note/search-sql";
import type { SearchHit, SearchResponse } from "@note/protocol";
import type { LocalDatabase } from "./database.js";

/**
 * Searching what this machine has, when there is no server (ADR 0041).
 *
 * The description that was true before, and still is: **"find it in what you have"**. The copy holds
 * the containers this account has looked at and the text of the documents this peer is a peer of, and
 * the shell says so on the results rather than letting them look like the server's.
 *
 * What has changed is everything about *how well*. This used to be SQLite FTS5 in a `:memory:`
 * database, built on the first offline search of every launch and thrown away with the process,
 * because an index over sealed values cannot be written down. It is now Postgres — the same
 * `websearch_to_tsquery`, the same `ts_rank_cd`, the same `ts_headline`, the same weighting, out of
 * `@note/search-sql` — over a projection that survives a launch.
 *
 * Three consequences worth stating, because a user would notice all three:
 *
 * - **A subtree filter is answerable.** `container` walks `parent_id` recursively, which is what the
 *   container search panel (ADR 0059) asks and what it had to refuse offline.
 * - **The ranking is the platform's**, not an approximation of it. A result list does not reorder
 *   itself when the network comes back.
 * - **Prefixes match again, and now they match on both sides.** FTS5 was given a trailing `*`, so
 *   "migra" found "migration", and the move to `simple` — whole tokens, no stemming — took that away
 *   to stop offline being quietly the more forgiving of the two. The platform has since put it back
 *   deliberately, for the word the caret is in, and `parseSearchWords` is the shared decision about
 *   which word that is. The leniency is the same leniency in both places, which is the part that
 *   matters.
 *
 * ### What is still not the server
 *
 * The **path** on a hit is as much of the ancestry as this machine happens to hold, walked up
 * `parent_id` and stopping wherever the copy stops. The server's is ACL-trimmed and complete; this
 * one is complete as far as it goes and simply shorter when the copy is. That is the same honesty as
 * the empty path it used to return, with more in it.
 *
 * And there is no ACL, because there is nobody to check against: one account, on one machine, holding
 * only what the server already agreed to send it.
 */

/** What the shell may ask for. The platform's own query shape, so there is no second code path. */
export interface LocalSearchQuery {
    q: string;
    type: string[];
    /** A subtree to search inside — the container search panel's whole question. */
    container?: string;
    /** Bounds on when it last changed and on when it was made, both on the shown dates (ADR 0184). */
    from?: string;
    to?: string;
    createdFrom?: string;
    createdTo?: string;
    limit: number;
    offset: number;
}

interface HitRow {
    container_id: string;
    type: string;
    title: string;
    icon: string | null;
    updated_at: string;
    created_at: string;
    snippet: string;
    rank: number;
}

interface PathRow {
    origin: string;
    id: string;
    title: string;
    type: string;
    depth: number;
}

/**
 * The types whose title is the opening of their text (`titleIsExcerpt`), out of the type listing this
 * machine holds — the same `/api/container-types` the shell draws its menus from. Nothing held, or
 * nothing readable, is no such type: the ranking is then the one it was before the flag existed.
 */
export function excerptTypesIn(held: { body: Buffer } | undefined): string[] {
    if (!held) {
        return [];
    }
    try {
        const types = JSON.parse(held.body.toString("utf8")) as { type: string; titleIsExcerpt?: boolean }[];
        return types.filter((type) => type.titleIsExcerpt === true).map((type) => type.type);
    } catch {
        return [];
    }
}

/**
 * The filters a search narrows by — the subtree, the types and the shown dates — pushed onto
 * `conditions`, with the statement's prelude as the answer: the `query` CTE, after the subtree's
 * walk when there is a scope. Bound in the order the SQL reads them.
 */
function searchFilters(
    query: LocalSearchQuery,
    bind: (value: unknown) => string,
    queryCte: string,
    conditions: string[]
): string {
    let prelude = `with recursive ${queryCte}`;

    if (query.container !== undefined) {
        const scope = bind(query.container);
        /**
         * The subtree, walked down `parent_id`.
         *
         * The server has a `root_id` column and takes a shortcut when the scope *is* a root;
         * there is no such column here, because `rootId` is not on the wire. The walk answers
         * the same question and is the only shape available — and it is bounded by what this
         * machine holds, which is a smaller tree than the server's by definition.
         */
        prelude =
            `with recursive subtree as (` +
            `select c.id from container c where c.id = ${scope}::uuid ` +
            `union all ` +
            `select child.id from container child join subtree on child.parent_id = subtree.id` +
            `), ` +
            queryCte;
        conditions.push("sd.container_id in (select id from subtree)");
    }
    if (query.type.length > 0) {
        conditions.push(`sd.type = any(${bind(query.type)}::text[])`);
    }
    // The shown dates, never the row's own — the server's columns and the server's rule, so
    // the same filter answers the same offline (ADR 0184).
    if (query.from) {
        conditions.push(`sd.shown_updated_at >= ${bind(query.from)}::timestamptz`);
    }
    if (query.to) {
        conditions.push(`sd.shown_updated_at <= ${bind(query.to)}::timestamptz`);
    }
    if (query.createdFrom) {
        conditions.push(`sd.shown_created_at >= ${bind(query.createdFrom)}::timestamptz`);
    }
    if (query.createdTo) {
        conditions.push(`sd.shown_created_at <= ${bind(query.createdTo)}::timestamptz`);
    }
    return prelude;
}

/**
 * What a pass matches on and ranks by: the text, a name as a run of characters, or — for the
 * correction — how close the title is; and whether its snippet is marked.
 */
function matchingSql(
    words: string,
    fuzzy: string | undefined,
    bind: (value: unknown) => string,
    excerpt: string
): { matches: string; ranking: string; rank: string; snippet: string } {
    // `word_similarity` is not symmetric, and the expression is `@note/search-sql`'s for
    // exactly that reason: the two databases getting its arguments the wrong way round is a
    // divergence no test would fail and every long title would feel.
    const alike = fuzzy === undefined ? undefined : fuzzyMatchSql("sd.title", bind(fuzzy));
    // A name is also matched as a run of characters, and every name hit ranks above every body
    // hit — the server's rule, from `@note/search-sql`, so the two lists are the same list.
    const pattern = nameContainsPattern(words);
    // The folders above a thing count towards finding it, always: the platform allows that only
    // inside the searcher's own trees, and this copy holds nothing the server did not already
    // show this person, names of folders included.
    const textMatch = searchMatchSql("sd.tsv", "query.tsq", "true");
    const matches = alike
        ? `${alike} >= ${fuzzyThreshold}`
        : words === ""
          ? "true"
          : pattern === ""
            ? textMatch
            : `(${textMatch} or (not ${excerpt} and ${nameContainsSql("sd.title", `${bind(pattern)}::text`)}))`;
    // With no words there is nothing to rank by, so the only order that means anything is the
    // most recently changed first — the server's rule, for the server's reason. A correction
    // ranks by how close the title is: nothing matched the text, so there is no cover density
    // to measure and the whole claim being made is about the title.
    const ranking = alike
        ? `${alike} desc, sd.shown_updated_at desc, sd.container_id desc`
        : words === ""
          ? "sd.shown_updated_at desc, sd.container_id desc"
          : `${nameTierSql("sd.title", "query.needle", "query.tsq", { vectorColumn: "sd.tsv", allowedSql: "true" }, excerpt)} asc, ` +
            `${rankOrderSql("sd.tsv", "query.tsq", excerpt)} desc, sd.shown_updated_at desc, sd.container_id desc`;
    const marked = words !== "" && alike === undefined;
    const rank = marked ? rankSql("sd.tsv", "query.tsq", excerpt) : "0";
    const snippet = snippetSql(escapeHtmlSql("sd.body"), "query.tsq", marked);
    return { matches, ranking, rank, snippet };
}

/**
 * The strict query, with the word the caret is in matched as a prefix.
 *
 * Written a second time here rather than shared with the server's: the two bind parameters
 * differently, and `@note/search-sql`'s rule is that the **decision** is shared and the SQL
 * around it is each side's. Keep the shape identical — a divergence here shows up as the
 * wrong rows, which is the kind that gets noticed.
 */
function strict(parts: SearchWords): (bind: (value: unknown) => string) => string {
    const config = `'${searchTextConfig}'::regconfig`;
    return (bind) => {
        const prefixed = (): string => `to_tsquery(${config}, quote_literal(${bind(parts.prefix)}) || ':*')`;
        if (parts.prefix === "") {
            return `websearch_to_tsquery(${config}, ${bind(parts.head)})`;
        }
        if (parts.head === "") {
            return prefixed();
        }
        const head = `websearch_to_tsquery(${config}, ${bind(parts.head)})`;
        return parts.combine === "or" ? `(${head} || ${prefixed()})` : `(${head} && ${prefixed()})`;
    };
}

/**
 * The statement of one search pass around the fragments {@link LocalSearch} built for it. It binds
 * nothing: every placeholder in the fragments was bound, in order, before this is assembled.
 */
function hitsQuery(parts: {
    prelude: string;
    rank: string;
    snippet: string;
    matches: string;
    conditions: readonly string[];
    ranking: string;
    pageSize: string;
    skip: string;
}): string {
    const { prelude, rank, snippet, matches, conditions, ranking, pageSize, skip } = parts;
    return `${prelude}
             select sd.container_id as container_id,
                    sd.type as type,
                    -- The container's own title rather than the indexed copy, so a rename shows up in
                    -- the list at once even though it only becomes matchable at the next harvest.
                    c.title as title,
                    c.icon as icon,
                    -- The container's dates rather than the indexed copy's, for the reason its title
                    -- is read live: a row re-sent with a newer date shows it before the next harvest.
                    coalesce(
                        c.source_updated_at,
                        c.source_created_at,
                        -- The column's default is minus infinity, which a row this machine has only
                        -- ever seen mentioned still carries. It is not a date and must not win a
                        -- coalesce; the indexed copy is the better answer for such a row.
                        nullif(c.updated_at, '-infinity'::timestamptz),
                        sd.shown_updated_at
                    ) as updated_at,
                    coalesce(
                        c.source_created_at,
                        nullif(c.created_at, '-infinity'::timestamptz),
                        sd.shown_created_at
                    ) as created_at,
                    ${rank} as rank,
                    ${snippet} as snippet
             from search_document sd
             join container c on c.id = sd.container_id
             cross join query
             where ${matches} and ${conditions.join(" and ")}
             order by ${ranking}
             limit ${pageSize} offset ${skip}`;
}

/**
 * Search over the copy's index, by the server's rules (`@note/search-sql`), for when there is no
 * server to ask.
 */
export class LocalSearch {
    constructor(
        private readonly db: LocalDatabase,
        /** See {@link excerptTypesIn}. Asked per search, so a listing that arrives later counts. */
        private readonly excerptTypes: () => readonly string[] = () => []
    ) {}

    async search(query: LocalSearchQuery): Promise<SearchResponse> {
        const words = query.q.trim();
        const scoped =
            query.type.length > 0 ||
            query.container !== undefined ||
            Boolean(query.from ?? query.to ?? query.createdFrom ?? query.createdTo);
        if (words === "" && !scoped) {
            // The server's rule, kept: neither words nor filters is not a question, and answering it
            // with everything would make an empty search box the most expensive query there is.
            // Offline that costs nothing to run and would still be the wrong answer to show.
            return { hits: [], hasMore: false };
        }

        const parsed = parseSearchWords(words);

        /**
         * The text answer, and — only when there is none at all — what the reader might have meant
         * (ADR 0066). The server's order, for the server's reason: a correction is a guess about
         * somebody's spelling, so it runs where the alternative is an empty list and nowhere else.
         */
        let rows = await this.attempt(query, words, strict(parsed));
        const needle = fuzzyCandidate(words);
        if (rows.length === 0 && needle !== "") {
            // Whether the snippet is highlighted is decided inside the pass, where `fuzzy` is known —
            // a corrected hit matched a title, so there is nothing in its body to mark.
            rows = (await this.attempt(query, words, strict(parsed), needle)) || rows;
        }

        const hasMore = rows.length > query.limit;
        const page = rows.slice(0, query.limit);
        const paths = await this.paths(page.map((row) => row.container_id));
        const hits: SearchHit[] = page.map((row) => searchHitFromRow(row, paths));
        return { hits, hasMore };
    }

    /**
     * One pass over the index: build the SQL, bind its own parameters, run it.
     *
     * A method rather than a single query because a search is allowed **two** — the text one,
     * and, only if that answers nothing at all, the spelling correction. They differ in what they
     * match on and what they rank by and in nothing else, so `fuzzy` is a parameter rather than a
     * second copy of the query with the filters restated.
     */
    private async attempt(
        query: LocalSearchQuery,
        words: string,
        tsq: (bind: (value: unknown) => string) => string,
        fuzzy?: string
    ): Promise<HitRow[]> {
        const params: unknown[] = [];
        const bind = (value: unknown): string => {
            params.push(value);
            return `$${params.length}`;
        };
        const conditions: string[] = [
            // A container in the trash is not findable, exactly as on the server. The copy keeps
            // it because a stored response mentioned it, which is not the same as offering it.
            "c.deleted_at is null"
        ];
        // Bound first, so the `query` CTE's placeholders come before the filters' — the SQL below
        // is assembled in a different order from the one the parameters are read in.
        const tsqSql = tsq(bind);
        const needle = `lower(${bind(words)}::text)`;
        // A chat message's title is its first line, not a name, and is ranked as the text it is —
        // the server's rule, from the same catalogue (`excerptTitleSql`).
        const excerptTypes = `${bind([...this.excerptTypes()])}::text[]`;
        const excerpt = excerptTitleSql("sd.type", "query.excerpt_types");
        const queryCte = `query as (select ${tsqSql} as tsq, ${needle} as needle, ${excerptTypes} as excerpt_types)`;

        const prelude = searchFilters(query, bind, queryCte, conditions);
        const { matches, ranking, rank, snippet } = matchingSql(words, fuzzy, bind, excerpt);

        // One row past the page, which is the whole of how `hasMore` is answered. There is no
        // over-fetching to do: the server scans in rounds because its ACL filter removes rows
        // after ranking, and here there is no filter and nothing to remove.
        const pageSize = bind(query.limit + 1);
        const skip = bind(query.offset);
        return this.db.query<HitRow>(
            hitsQuery({ prelude, rank, snippet, matches, conditions, ranking, pageSize, skip }),
            params
        );
    }

    /**
     * The ancestry of each hit, root first — which the offline index could not produce at all before
     * there was a `container` table to walk.
     *
     * One query for the whole page, the same shape the server uses. Where the server then trims what
     * the ACL says this user cannot see, this trims nothing and simply stops where the copy does: a
     * path here is as much of the tree as this machine has been told about.
     */
    private async paths(ids: string[]): Promise<Map<string, SearchPathEntry[]>> {
        if (ids.length === 0) {
            return new Map();
        }
        const rows = await this.db.query<PathRow>(
            `with recursive up as (
                 select c.id as origin, c.id, c.parent_id, c.title, c.type, 0 as depth
                 from container c where c.id = any($1::uuid[])
                 union all
                 select up.origin, parent.id, parent.parent_id, parent.title, parent.type, up.depth + 1
                 from container parent join up on parent.id = up.parent_id
             )
             select origin, id, title, type, depth from up where depth > 0 order by origin, depth desc`,
            [ids]
        );
        return groupSearchPaths(rows);
    }
}
