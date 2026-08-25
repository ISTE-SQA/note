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

/**
 * What `websearch_to_tsquery` should be given, and what should be matched as a **prefix** instead.
 *
 * The reason this exists is `simple` (above): no stemming means whole-token matching, so a search box
 * that is read literally answers nothing at all until the last word is finished. Typing `docum` finds
 * no document; typing `test` finds nothing named `tests`. For a box whose job is "open that thing"
 * that is not strictness, it is a box that is wrong for the first six keystrokes out of seven.
 *
 * **Only the trailing word, and only when it is still being typed.** The rest of the query is handed
 * to `websearch_to_tsquery` untouched, so quoted phrases, `or` and a leading `-` all keep working —
 * they are what the empty search panel tells the reader they can use. The word after the last space
 * is the one the caret is in, and that is the one nobody has finished.
 *
 * It is **not** a prefix when:
 *
 * - the input ends in whitespace — a word followed by a space is a word somebody finished;
 * - the trailing token starts with `-` — an exclusion that is half typed would hide far more than it
 *   was ever going to, and it would do it while the reader was still typing the word;
 * - the quotes are unbalanced, which means the caret is inside a phrase and the phrase is websearch's;
 * - the token is `and`, which websearch reads as an operator rather than as a word;
 * - nothing survives {@link prefixLexeme}.
 *
 * A trailing `or` is the one operator that has to be understood rather than avoided: `mail or arch`
 * splits into a head of `mail`, a prefix of `arch`, and a `combine` of `"or"`, because gluing them
 * back together with `&&` would answer a question nobody asked.
 *
 * Shared because it decides **which words have to match exactly**, and two databases disagreeing about
 * that is precisely the silent divergence this module exists to prevent (ADR 0061). The SQL each side
 * builds from it is three lines and structurally obvious; this is the part that is neither.
 */
export interface SearchWords {
    /** For `websearch_to_tsquery`. Empty when the whole query is one unfinished word. */
    head: string;
    /** The lexeme to match as `<prefix>:*`. Empty when nothing should be prefixed. */
    prefix: string;
    /** How to join the two. `"or"` only where the reader wrote a trailing `or`. */
    combine: "and" | "or";
    /**
     * Every word as a prefix, for the **second attempt** — see the callers.
     *
     * `mail arch` finds nothing strictly: `mail` has to match a whole token, and the container is
     * called `Mailbox architecture`. Prefixing all of them finds it. This is deliberately not the
     * first thing tried: a word somebody finished typing is a word they meant, and answering `test`
     * with `testament` ahead of `test` would be a worse box than the strict one. So it is what the
     * search falls back to when the strict answer is **empty**, where the alternative is nothing.
     *
     * Empty when the query has operators or quotes in it — a fallback that quietly drops a `-`
     * exclusion or flattens a phrase is answering a different question, and doing that only when the
     * first answer was empty makes it *harder* to notice, not easier.
     */
    relaxed: string[];
}

/**
 * Strips what `to_tsquery` would read as syntax, leaving one lexeme.
 *
 * The result is still passed through `quote_literal` in SQL, so this is not the escaping — it is what
 * keeps a half-typed `foo(` or `a:b` from becoming a query error in the middle of somebody's typing.
 * Everything else is kept, umlauts and CJK included: the corpus is mixed and the configuration is
 * `simple`, so a lexeme is whatever the reader typed.
 */
export function prefixLexeme(word: string): string {
    return word.replace(/[\s&|!()<>:*'"\\]/g, "");
}

/** The words `websearch_to_tsquery` treats as operators rather than as text. */
const operators = new Set(["and", "or", "not"]);

export function parseSearchWords(input: string): SearchWords {
    const none: SearchWords = { head: input.trim(), prefix: "", combine: "and", relaxed: [] };
    const relaxed = relaxedTerms(input);

    // A trailing space is the reader saying they are done with that word.
    if (input === "" || /\s$/.test(input)) {
        return { ...none, relaxed };
    }
    // An odd number of quotes means the caret is inside a phrase, and a phrase is websearch's.
    if ((input.match(/"/g) ?? []).length % 2 === 1) {
        return { ...none, relaxed };
    }

    const at = input.trimEnd().lastIndexOf(" ");
    const tail = at === -1 ? input.trim() : input.slice(at + 1);
    let head = at === -1 ? "" : input.slice(0, at).trim();

    /**
     * A token with a quote in it belongs to a phrase, whichever end of one it is.
     *
     * The balance check above is not enough on its own: `report "brown fox"` is balanced, and its last
     * token is `fox"`. Stripping the quote to make a lexeme would leave a *head* of `report "brown` —
     * an opening quote with nothing to close it — so the phrase the reader typed would quietly become
     * something else. Caught by `honours a quoted phrase` in the server's suite, which is exactly the
     * kind of thing that test is for.
     */
    if (tail.includes('"') || tail.startsWith("-") || operators.has(tail.toLowerCase())) {
        return { ...none, relaxed };
    }
    const prefix = prefixLexeme(tail);
    if (prefix === "") {
        return { ...none, relaxed };
    }

    // `mail or arch`: the operator belongs to the join, not to the head.
    let combine: "and" | "or" = "and";
    const headTail = head.split(/\s+/).pop() ?? "";
    if (headTail.toLowerCase() === "or") {
        combine = "or";
        head = head.slice(0, head.length - headTail.length).trim();
    }

    return { head, prefix, combine, relaxed };
}

/**
 * Every word of a plain query, as lexemes. Empty for anything websearch would read as more than words.
 *
 * See {@link SearchWords.relaxed} for why an operator anywhere disqualifies the whole fallback.
 */
function relaxedTerms(input: string): string[] {
    if (input.includes('"') || input.includes("-")) {
        return [];
    }
    const words = input.trim().split(/\s+/).filter(Boolean);
    if (words.some((word) => operators.has(word.toLowerCase()))) {
        return [];
    }
    const terms = words.map(prefixLexeme).filter(Boolean);
    return terms.length > 0 ? terms : [];
}
