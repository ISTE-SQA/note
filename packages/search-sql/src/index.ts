/**
 * The parts of full-text search that **two Postgres databases must agree on** (ADR 0041).
 *
 * There are two now. The platform's is Postgres behind an ACL join (D6); the desktop app's is PGlite
 * — Postgres compiled to WebAssembly — holding a projection of what the server has already told this
 * machine. That second one exists so that search survives a launch and can be scoped to a subtree
 * offline, which [ADR 0041](../../docs/adr/0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md) could not do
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
 * Not here: the queries themselves. ADR 0041 said "the search SQL is extracted so the server and the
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
 * above one that merely mentions the word — and the **path**, the names of the folders above it, below
 * both.
 *
 * The path is there so that a note in a folder called "Test" is found by `test note`: people remember
 * where they put a thing as part of what it is called. It is weight `C` so that it can be told apart
 * and filtered out again (`ts_filter`) wherever it must not count — ranking, and a row from a tree the
 * searcher may only partly read. See {@link searchMatchSql}.
 *
 * Written as a generated column on both sides, so no code path can write text and forget to reindex
 * it. `coalesce` because any part may be empty — a folder has no body, a root has no path, and a file
 * whose text extraction has not run yet has no body *yet*.
 */
export function searchVectorSql(titleColumn = "title", bodyColumn = "body", pathColumn = "path"): string {
    return (
        `setweight(to_tsvector('${searchTextConfig}', coalesce(${titleColumn}, '')), 'A') || ` +
        `setweight(to_tsvector('${searchTextConfig}', coalesce(${bodyColumn}, '')), 'B') || ` +
        `setweight(to_tsvector('${searchTextConfig}', coalesce(${pathColumn}, '')), 'C')`
    );
}

/** The stored vector without its path: what a row says about itself. */
export function ownWordsSql(vectorColumn: string): string {
    return `ts_filter(${vectorColumn}, '{a,b}')`;
}

/**
 * The same query with every `and` turned into `or`: "does this row hold **any** of the words".
 *
 * `querytree` is the query as the index sees it, negations already taken out, and a query that was
 * nothing but negations comes back as `T` — for that one the query itself is used, since a path is
 * no help to it anyway.
 */
export function anyWordSql(queryColumn: string): string {
    return `case when querytree(${queryColumn}) = 'T' then ${queryColumn} else replace(querytree(${queryColumn}), ' & ', ' | ')::tsquery end`;
}

/**
 * Whether a row matches the words, with its path helping and not deciding.
 *
 * The row's own words — title and body — must match the whole query, **or** match at least one of the
 * words while the path supplies the rest. The second half is what finds `test note`; requiring one word
 * of the row's own is what keeps `test` from answering with everything inside a folder called Test.
 *
 * `pathAllowedSql` is where the path may count at all. The platform passes "this row is in a tree the
 * searcher owns", because the names of folders above something shared with you were not shared with
 * you, and finding a thing by them would say what they are called. The desktop copy passes `true`: it
 * only ever holds what the server already showed this person.
 *
 * The leading `@@` against the stored vector is what lets the GIN index answer; the rest re-checks the
 * rows it found.
 */
export function searchMatchSql(vectorColumn: string, queryColumn: string, pathAllowedSql: string): string {
    const own = ownWordsSql(vectorColumn);
    return (
        `(${vectorColumn} @@ ${queryColumn} and (${own} @@ ${queryColumn} or ` +
        `((${pathAllowedSql}) and ${own} @@ (${anyWordSql(queryColumn)}))))`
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
export function rankSql(vectorColumn: string, queryColumn: string, excerptSql = "false"): string {
    if (excerptSql === "false") {
        return `ts_rank_cd(${ownWordsSql(vectorColumn)}, ${queryColumn})`;
    }
    // A title that is the opening of the body is in the body already: weighting it again as a name
    // scored a chat message's first line twice, and a word there beat the same word anywhere else.
    return (
        `ts_rank_cd(case when ${excerptSql} then ts_filter(${vectorColumn}, '{b}') ` +
        `else ${ownWordsSql(vectorColumn)} end, ${queryColumn})`
    );
}

/**
 * Whether a row's title is **the opening of its own text** rather than a name (a type's manifest
 * `titleIsExcerpt`): a chat message, titled with its first line. Such a title takes no part in ranking
 * — see {@link nameTierSql} and {@link rankSql}, which take this as their `excerptSql`.
 *
 * `typesExpression` is a `text[]` the caller binds, built from the type catalogue each side holds:
 * the platform's registry, and the copy's stored `/api/container-types`.
 */
export function excerptTitleSql(typeColumn: string, typesExpression: string): string {
    return `${typeColumn} = any(${typesExpression})`;
}

/**
 * {@link rankSql} as it is **ordered by**: rounded to a tenth, so that recency decides between hits
 * whose text matched about equally well.
 *
 * Unrounded, a page that says the word four times beat one that says it three times however old it
 * was, and recency — the next key — decided almost nothing, because two `ts_rank_cd` values are rarely
 * equal. What the reader means by "equally good" is coarser than that, and between two of those the
 * one that happened more recently is the one they are looking for. The path is not part of the rank:
 * where a thing is filed says nothing about how well its text matched.
 */
export function rankOrderSql(vectorColumn: string, queryColumn: string, excerptSql = "false"): string {
    return `round(${rankSql(vectorColumn, queryColumn, excerptSql)}::numeric, 1)`;
}

/**
 * How much of a row's **name** the query is, for ordering ahead of {@link rankSql}. Lower is better.
 *
 * - `0` — the name *is* the query, ignoring case and a file extension: `readme` against `README.md`;
 * - `1` — the name starts with it;
 * - `2` — the query appears somewhere in the name, as its words or as a run of characters;
 * - `3` — the name and the path together hold the query, the name at least one word of it: `test note`
 *   against a note in a folder called Test;
 * - `4` — only the body matched.
 *
 * A tier and not a weight, because a weight is a multiplier and a body adds up. `ts_rank_cd` scores a
 * title hit 1.0 and every body mention 0.4, so any page that says a word three times outranked the file
 * *called* that word — measured on the dev instance, `architecture` put a paper that cites it first and
 * the page named "Architecture notes" fourth. `setweight` above always meant to say the name wins; this
 * is the part that makes it true. The palette's "open that thing" is the question it serves, and a
 * body match is still in the list, below every name.
 *
 * A row whose title is not a name at all ({@link excerptTitleSql}, `excerptSql`) is always `4`: a chat
 * message titled "Alice, can you check…" is a body that mentions Alice, and ranking it as a thing
 * *called* Alice put last year's messages above the room and the person of that name.
 *
 * `needleColumn` holds the query already lowercased and trimmed; `titleColumn` and `queryColumn` are the
 * row's title and the `tsquery`. All three are column references, so nothing is interpolated here.
 */
export function nameTierSql(
    titleColumn: string,
    needleColumn: string,
    queryColumn: string,
    path: { vectorColumn: string; allowedSql: string },
    excerptSql = "false"
): string {
    const name = `lower(${titleColumn})`;
    // An extension of one to eight letters or digits, so `v1.2` keeps its dot and `notes.md` loses its.
    const bare = `regexp_replace(${name}, '\\.[a-z0-9]{1,8}$', '')`;
    const vector = path.vectorColumn;
    return (
        `case ` +
        (excerptSql === "false" ? "" : `when ${excerptSql} then 4 `) +
        `when ${name} = ${needleColumn} or ${bare} = ${needleColumn} then 0 ` +
        `when starts_with(${name}, ${needleColumn}) then 1 ` +
        `when strpos(${name}, ${needleColumn}) > 0 ` +
        `or to_tsvector('${searchTextConfig}', coalesce(${titleColumn}, '')) @@ ${queryColumn} then 2 ` +
        `when (${path.allowedSql}) and ts_filter(${vector}, '{a,c}') @@ ${queryColumn} ` +
        `and ts_filter(${vector}, '{a}') @@ (${anyWordSql(queryColumn)}) then 3 ` +
        `else 4 end`
    );
}

/**
 * Rewrites `search_document.path` for some containers — and, with `descendants`, for everything
 * beneath them — from the names of their ancestors, root first, joined by ` / `.
 *
 * A path is a fact about other rows, so it goes stale when one of *them* changes: a folder renamed or
 * moved changes the path of everything inside it and nothing inside it is touched. Each side therefore
 * calls this for a container whose own name or place changed, with `descendants`; and for a new or
 * reindexed row without, which costs one short walk up.
 *
 * `idsExpression` is the caller's bound `uuid[]`; the tables are named because the platform's and the
 * copy's are named the same but reached differently. Only rows whose path actually differs are written,
 * so a refresh that finds nothing to do writes nothing — which matters on the copy, where a write is a
 * new heap tuple in every index.
 */
export function refreshPathsSql(
    idsExpression: string,
    descendants: boolean,
    tables: { containers: string; documents: string } = { containers: "container", documents: "search_document" }
): string {
    const { containers, documents } = tables;
    const scope = descendants
        ? `scope as (select id from ${containers} where id = any(${idsExpression}) ` +
          `union select child.id from ${containers} child join scope on child.parent_id = scope.id), `
        : `scope as (select unnest(${idsExpression}) as id), `;
    return (
        `with recursive ${scope}` +
        `up as (select s.id as origin, c.parent_id as next, ''::text as path, 0 as depth ` +
        `from scope s join ${containers} c on c.id = s.id ` +
        `union all select up.origin, p.parent_id, ` +
        `case when up.path = '' then p.title else p.title || ' / ' || up.path end, up.depth + 1 ` +
        `from up join ${containers} p on p.id = up.next where up.depth < 64), ` +
        `paths as (select distinct on (origin) origin, path from up order by origin, depth desc) ` +
        `update ${documents} sd set path = paths.path from paths ` +
        `where sd.container_id = paths.origin and sd.path is distinct from paths.path`
    );
}

/**
 * The shortest query matched as a run of characters inside a name. Three, because that is one trigram
 * and the index {@link fuzzyIndexSql} builds can answer nothing shorter without reading every row.
 */
export const nameMatchMinLength = 3;

/**
 * The `ilike` pattern that finds the query **inside** a name, or `""` where it must not be tried.
 *
 * `simple` keeps `meeting-notes.md` as one token, so neither `notes` nor `meeting notes` matched a file
 * by the words anyone would use for it — the text query can only see the name the way the tokeniser
 * cut it. A run of characters in the title is how people think of a file name, and it is still a claim
 * about the name, so it is ranked by {@link nameTierSql} like any other name hit.
 *
 * Refused for the same syntax {@link fuzzyCandidate} refuses — a phrase, an exclusion, an operator —
 * because matching those as characters answers a different question. A hyphen *inside* a word is a
 * file name and is allowed; one that starts a word is an exclusion and is not.
 */
export function nameContainsPattern(input: string): string {
    const words = input.trim();
    if (words.length < nameMatchMinLength || words.includes('"')) {
        return "";
    }
    const tokens = words.split(/\s+/);
    if (tokens.some((token) => token.startsWith("-") || operators.has(token.toLowerCase()))) {
        return "";
    }
    return `%${words.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

/** Whether a title contains the pattern above. Case-insensitive, and answerable from the trigram index. */
export function nameContainsSql(titleColumn: string, patternExpression: string): string {
    return `${titleColumn} ilike ${patternExpression}`;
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
 * **The input arrives trimmed**, from every caller: the shell trims before it sends, the platform
 * trims again, and the desktop's index trims too. So there is no "the reader typed a space, they must
 * have finished that word" rule here — it was written, and it could never fire. A word is the last
 * word or it is not.
 *
 * It is **not** a prefix when:
 *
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
 * What this deliberately does **not** do is prefix the words the reader finished. `mail arch` finds
 * `Mailbox architecture` only if `mail` matches a whole token; where it does not, the answer is
 * empty and {@link fuzzyCandidate} is what gets a second look at it. Prefixing everything was tried
 * and is not wanted: it turns every finished word into a guess, and the box stops meaning what it
 * says at the moment the reader has stopped typing and started reading.
 *
 * Shared because it decides **which words have to match exactly**, and two databases disagreeing about
 * that is precisely the silent divergence this module exists to prevent (ADR 0041). The SQL each side
 * builds from it is three lines and structurally obvious; this is the part that is neither.
 */
export interface SearchWords {
    /** For `websearch_to_tsquery`. Empty when the whole query is one unfinished word. */
    head: string;
    /** The lexeme to match as `<prefix>:*`. Empty when nothing should be prefixed. */
    prefix: string;
    /** How to join the two. `"or"` only where the reader wrote a trailing `or`. */
    combine: "and" | "or";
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

/**
 * Splits what the reader typed into what `websearch_to_tsquery` reads and the one unfinished word to
 * match as a prefix — see {@link SearchWords}.
 */
export function parseSearchWords(input: string): SearchWords {
    const words = input.trim();
    const none: SearchWords = { head: words, prefix: "", combine: "and" };

    if (words === "") {
        return none;
    }
    // An odd number of quotes means the caret is inside a phrase, and a phrase is websearch's.
    if ((words.match(/"/g) ?? []).length % 2 === 1) {
        return none;
    }

    const at = words.lastIndexOf(" ");
    const tail = at === -1 ? words : words.slice(at + 1);
    let head = at === -1 ? "" : words.slice(0, at).trim();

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
        return none;
    }
    const prefix = prefixLexeme(tail);
    if (prefix === "") {
        return none;
    }

    // `mail or arch`: the operator belongs to the join, not to the head.
    let combine: "and" | "or" = "and";
    const headTail = head.split(/\s+/).pop() ?? "";
    if (headTail.toLowerCase() === "or") {
        combine = "or";
        head = head.slice(0, head.length - headTail.length).trim();
    }

    return { head, prefix, combine };
}

/**
 * How alike two strings have to be before one is offered as a correction of the other.
 *
 * Chosen by measurement rather than by taste, against a corpus of ~8 800 indexed titles: `documnet`
 * scores 0.56 against the documents, `calender` 0.67 against the calendar, `quokak` 0.57, `notificaton`
 * 0.75 — and `xylophone`, which is a real word that is simply not in the corpus, scores 0.20. Nothing
 * nonsensical clears 0.45 and every ordinary typo does.
 *
 * Lowering it to 0.40 buys one more case — a transposition in the *middle* of a long word, like
 * `attnetion`, which destroys four trigrams at once — and costs a fifteenfold increase in what
 * `mailbnox` matches. Trigram similarity cannot see that kind of typo cheaply, and pretending
 * otherwise by loosening the threshold makes every other query worse. It is a stated limit rather
 * than a hidden one.
 */
export const fuzzyThreshold = 0.45;

/**
 * The shortest query worth correcting.
 *
 * Under four characters a typo and a prefix are the same string, and trigram similarity says so: `hte`
 * scores 0.50 against ten unrelated titles because three characters is one trigram. There is also
 * nothing to gain — a query that short is answered by the prefix pass or by nothing at all.
 */
export const fuzzyMinLength = 4;

/**
 * What to offer to `word_similarity`, or `""` for a query that must not be corrected.
 *
 * Trigram matching does not read syntax: it would compare the *characters* `report -draft` against a
 * title, quietly turning an exclusion into part of the thing being matched. So a query holding a
 * phrase, an exclusion or an operator is disqualified whole. That matters more here than it looks,
 * because the correction only runs when the strict answer was **empty** — which is exactly the moment
 * nobody is in a position to notice that the answer they got was to a different question.
 */
export function fuzzyCandidate(input: string): string {
    const words = input.trim();
    if (words.length < fuzzyMinLength) {
        return "";
    }
    if (words.includes('"') || words.includes("-")) {
        return "";
    }
    if (words.split(/\s+/).some((word) => operators.has(word.toLowerCase()))) {
        return "";
    }
    return words;
}

/**
 * How well a query matches **some run of words inside** a title, between 0 and 1.
 *
 * `word_similarity` rather than `similarity`: the latter compares whole strings, so a good match
 * against a long title scores badly for the length of the rest of it — `documnet` against
 * "on the root level, create a new document with the text Hello World" is 0.08 by `similarity` and
 * 0.56 by this. The argument order is not symmetric and this one is the right way round: the query is
 * the extent being looked for, the title is where it is looked for.
 *
 * The title only. A trigram index over every body in the instance is a large index over text nobody
 * is correcting the spelling of — the case this exists for is "I know what it is called and I typed
 * it wrong", and that is a title.
 */
export function fuzzyMatchSql(titleColumn: string, queryExpression: string): string {
    return `word_similarity(${queryExpression}, ${titleColumn})`;
}

/**
 * The trigram index the match above needs, and the extension it needs first.
 *
 * Written here so the platform's migration and the desktop's `create table` cannot disagree about
 * which operator class the index uses — a `gin_trgm_ops` index and a `gist_trgm_ops` one answer the
 * same query at very different speeds, and neither errors.
 */
export const fuzzyExtensionSql = "create extension if not exists pg_trgm";

/** The `create index` for the trigram index on a table's title column. */
export function fuzzyIndexSql(table: string, titleColumn = "title"): string {
    return `create index if not exists ${table}_title_trgm_idx on ${table} using gin (${titleColumn} gin_trgm_ops)`;
}

export * from "./hits.js";
