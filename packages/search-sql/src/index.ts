/**
 * The parts of full-text search that **two Postgres databases must agree on** (ADR 0061).
 *
 * There are two now. The platform's is Postgres behind an ACL join (D6); the desktop app's is PGlite
 * — Postgres compiled to WebAssembly — holding a projection of what the server has already told this
 * machine. That second one exists so that search survives a launch and can be scoped to a subtree
 * offline, which [ADR 0044](../../docs/adr/0044-offline-search-is-over-what-you-have.md) could not do
 * over a sealed cache of responses.
 *
 * Two Postgres instances answering the same question is a piece of luck: `tsvector`,
 * `websearch_to_tsquery`, `ts_headline`, `ts_rank_cd` and recursive CTEs are all core, so offline
 * ranking can be *identical* rather than approximate. That luck lasts exactly as long as both sides
 * spell the query the same way, and the ways they can quietly stop are all in this file.
 *
 * ### What is here, and what is deliberately not
 *
 * Here: the things that would diverge **silently**. A different text search configuration, different
 * `setweight` weights, different `ts_headline` options or a different escaping rule all produce
 * plausible results that are simply not the platform's — no error, no failing test, just a desktop
 * app that ranks things differently from the web and a user who cannot say why.
 *
 * Not here: the queries themselves. ADR 0061 said "the search SQL is extracted so the server and the
 * desktop share one source", and building one query for both turned out to be the wrong shape for
 * either. The server scans in rounds because the ACL filter removes rows after ranking, so it must
 * over-fetch and go again; the desktop has one user, no ACL and nothing to filter, so it asks once.
 * Forcing those through a common builder would mean a builder with an ACL-shaped hole in it, used by
 * one caller. The **fragments** are shared, each query composes them, and the divergence that is left
 * is structural — a wrong subtree walk gives visibly wrong results and both sides have tests for it.
 *
 * Nothing here touches a driver, and nothing here interpolates user input: every function returns SQL
 * *text* built from its own constants. Values are still bound as parameters by the caller.
 */

/**
 * The text search configuration both sides index and query with.
 *
 * `simple` — no stemming, no stop words — because the corpus is mixed German and English and a
 * stemmer for the wrong language mangles more than it helps. The consequence worth knowing, because
 * it surprises people writing tests: `websearch_to_tsquery` over `simple` matches **whole tokens**,
 * so "Zibble" finds neither "Zibbleprobe" nor "Zibbledoc".
 *
 * The generated column and the query must name the same one or the index is silently not used and the
 * matches are silently different.
 */
export const searchTextConfig = "simple";

/**
 * The stored `tsvector`: the title weighted above the body, so a container whose *name* matches ranks
 * above one that merely mentions the word.
 *
 * Written as a generated column on both sides, so no code path can write text and forget to reindex
 * it. `coalesce` because either half may be empty — a folder has no body, and a file whose text
 * extraction has not run yet has no body *yet*.
 */
export function searchVectorSql(titleColumn = "title", bodyColumn = "body"): string {
    return (
        `setweight(to_tsvector('${searchTextConfig}', coalesce(${titleColumn}, '')), 'A') || ` +
        `setweight(to_tsvector('${searchTextConfig}', coalesce(${bodyColumn}, '')), 'B')`
    );
}

/**
 * `ts_headline`'s markup, and the contract the client's snippet renderer is written against.
 *
 * `<mark>` is the only markup allowed to appear in a snippet, which is why the body it is given is
 * HTML-escaped first ({@link escapeHtmlSql}): the client rebuilds the marks as elements and escapes
 * everything else, so a document containing `<script>` is a document containing the *words*.
 *
 * Two fragments rather than one so that a match near the end of a long page is still shown with the
 * one near the beginning, and small enough that a result list is a list rather than a wall.
 */
export const headlineOptions = "StartSel=<mark>,StopSel=</mark>,MaxFragments=2,MinWords=5,MaxWords=25";

/**
 * HTML-escapes a text column, in SQL, before `ts_headline` puts its own markup into it.
 *
 * `&` first, or the escapes escape each other: `<` → `&lt;` → `&amp;lt;`. The order is the whole
 * correctness of this and is the reason it is written once.
 */
export function escapeHtmlSql(column: string): string {
    return `replace(replace(replace(${column}, '&', '&amp;'), '<', '&lt;'), '>', '&gt;')`;
}

/**
 * How well a row matches, for ordering.
 *
 * `ts_rank_cd` rather than `ts_rank`: cover density counts how *close together* the matched terms
 * are, so a page where the words appear in one sentence outranks one where they appear in different
 * sections. For a mixed corpus of notes and mail that is the more useful of the two, and both sides
 * must use the same one or a hit ranks differently depending on whether the network was up.
 */
export function rankSql(vectorColumn: string, queryColumn: string): string {
    return `ts_rank_cd(${vectorColumn}, ${queryColumn})`;
}

/**
 * The snippet, given a body expression that is **already escaped**.
 *
 * With no words there is nothing to highlight, and `ts_headline` would hand back the head of the body
 * dressed up as a match. The opening of the text is still the most useful thing to show, so it is
 * taken plainly — and escaped exactly the same way, because the client renders a snippet as markup
 * either way and must not have to ask which kind it is holding.
 */
export function snippetSql(escapedBody: string, queryColumn: string, hasWords: boolean): string {
    return hasWords
        ? `ts_headline('${searchTextConfig}'::regconfig, ${escapedBody}, ${queryColumn}, '${headlineOptions}')`
        : `left(${escapedBody}, 200)`;
}
