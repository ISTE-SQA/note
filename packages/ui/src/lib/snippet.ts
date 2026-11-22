/**
 * Building the `snippet` of a search hit, for a container type that answers its own `Ctrl+F`
 * (ADR 0059).
 *
 * The contract is the server's, restated for the two providers that produce hits without touching
 * Postgres: **everything is escaped, `<mark>` is the only tag that may appear**, and the shell
 * rebuilds the marks as elements rather than trusting the string (`snippet.ts` in the client). A
 * provider that hand-rolled this would eventually hand back a `<script>` that was in the document,
 * because a snippet is the one field the UI renders as markup rather than as text.
 *
 * Here rather than in either plugin because it is needed by both — the document reads its markdown
 * source, the file reads a PDF's text layer — and a plugin may never import another (§2.5).
 */

/** Either side of a match, in characters. Enough to see the phrase; short enough for one row. */
const defaultContext = 48;

/**
 * Escapes the three characters that could start a tag. Ampersand first, or the escapes escape each
 * other — the same ordering, and the same reason, as `SearchService.escapedBody`.
 */
export function escapeSnippet(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * The text around `[from, to)` with the match wrapped in `<mark>`, elided at whichever end was cut.
 *
 * Whitespace is collapsed: a snippet is one line in a narrow column, and a match spanning a paragraph
 * break would otherwise push the rest of the row out of view.
 */
export function snippetAround(source: string, from: number, to: number, context = defaultContext): string {
    const start = Math.max(0, from - context);
    const end = Math.min(source.length, to + context);
    const flatten = (text: string): string => escapeSnippet(text).replace(/\s+/g, " ");
    const head = start > 0 ? "…" : "";
    const tail = end < source.length ? "…" : "";
    return `${head}${flatten(source.slice(start, from))}<mark>${flatten(source.slice(from, to))}</mark>${flatten(source.slice(to, end))}${tail}`;
}

/**
 * Every occurrence of any of `words`, marked, in text that is otherwise escaped.
 *
 * For the providers whose hit is not a range in a body but a **record that matched** — a library's
 * author and year, a table of fields — where there is no single offset to quote around and the
 * evidence is "these words, in this line".
 *
 * Escaping and marking are done in one pass over the *source*, segment by segment, rather than
 * escaping first and searching the escaped text: `&` becomes five characters, so an offset taken
 * before the escape does not survive it, and an offset taken after it can land inside an entity.
 * Overlapping matches are merged, so "car" and "cart" do not produce a mark inside a mark.
 */
export function markWords(text: string, words: readonly string[]): string {
    const needles = [...new Set(words.map((word) => word.toLowerCase()).filter(Boolean))];
    if (needles.length === 0) {
        return escapeSnippet(text);
    }
    const lower = text.toLowerCase();
    const ranges: { from: number; to: number }[] = [];
    for (const needle of needles) {
        let at = lower.indexOf(needle);
        while (at !== -1) {
            ranges.push({ from: at, to: at + needle.length });
            at = lower.indexOf(needle, at + needle.length);
        }
    }
    ranges.sort((left, right) => left.from - right.from || left.to - right.to);

    /**
     * Overlapping and touching runs become one, before anything is written.
     *
     * Merging as it writes is not the same thing and is what this did first: "car" and "cart" over
     * `carts` emitted `<mark>car</mark><mark>t</mark>s`, which renders as two highlights with a seam
     * down the middle of one word. `<=` rather than `<`, so two words that happen to be adjacent are
     * one highlight too — a gap of nothing between two marks is a seam as well.
     */
    const merged: { from: number; to: number }[] = [];
    for (const range of ranges) {
        const last = merged.at(-1);
        if (last && range.from <= last.to) {
            last.to = Math.max(last.to, range.to);
        } else {
            merged.push({ ...range });
        }
    }

    let out = "";
    let cursor = 0;
    for (const range of merged) {
        out += escapeSnippet(text.slice(cursor, range.from));
        out += `<mark>${escapeSnippet(text.slice(range.from, range.to))}</mark>`;
        cursor = range.to;
    }
    return out + escapeSnippet(text.slice(cursor));
}

/**
 * The words of a search query worth marking in a **name**: what the reader typed, less what only tells
 * the search what to do — an exclusion (`-draft`), an operator (`or`) and the quotes around a phrase.
 *
 * The server marks the words in a body (`ts_headline`); a name is drawn by the row, and the row has only
 * the query. Marked by {@link markWords}, which matches a run of characters, so the word still being
 * typed lights up in a name that starts with it — the same prefix the search matched.
 */
export function queryWords(query: string): string[] {
    return query
        .split(/\s+/)
        .filter((word) => word !== "" && !word.startsWith("-") && !["and", "or", "not"].includes(word.toLowerCase()))
        .map((word) => word.replace(/["'()*:&|!<>]/g, ""))
        .filter((word) => word !== "");
}

/**
 * The other end of the same rule: turning a snippet **back** into something that can be rendered.
 *
 * Everything above produces the string; everything below consumes one. They are in the same file
 * because the contract is one contract — `<mark>` is the only tag, everything else is escaped — and
 * splitting it across two packages is how one end quietly stops holding up its half.
 *
 * The consuming end does not take the producing end on trust. A snippet is user-authored content,
 * it is the one place that content reaches the DOM of a search list, and a single escaping bug at
 * the far end would otherwise be script execution in the shell's origin, where the access token
 * lives. So the string is never parsed as markup: it is split on the `<mark>` markers we asked for,
 * and every other character comes out as text for the caller to put in a text node, where markup is
 * text and nothing else.
 */

export interface SnippetSegment {
    text: string;
    /** Whether the server marked this run as matching the query. */
    marked: boolean;
}

/** The named entities a Postgres headline and the server's escaper can emit. */
const namedEntities: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " "
};

/**
 * Undoes the server's escaping, since the result goes into a text node rather than into markup.
 * Written out rather than delegated to the browser (assigning to `innerHTML` on a detached element,
 * the usual trick) because that would be the very parse this module exists to avoid.
 */
export function decodeEntities(value: string): string {
    return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, reference: string) => {
        const name = reference.toLowerCase();
        if (name.startsWith("#x") || name.startsWith("#")) {
            const code = name.startsWith("#x")
                ? Number.parseInt(name.slice(2), 16)
                : Number.parseInt(name.slice(1), 10);
            // 0 and anything past the last code point are the ones `fromCodePoint` throws on; leaving
            // a reference we cannot read as literal text is the harmless answer.
            return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
        }
        return namedEntities[name] ?? whole;
    });
}

/**
 * Splits a search snippet into plain and marked runs of decoded text, for rendering as text nodes and
 * elements rather than as markup. `<mark>` is the only tag recognised; nothing else survives the split.
 */
export function parseSnippet(snippet: string): SnippetSegment[] {
    const segments: SnippetSegment[] = [];
    let marked = false;
    // Every tag is a separator, so the pieces alternate by construction. A malformed run
    // (`<mark><mark>`) can only ever put a highlight in the wrong place: the split has already thrown
    // away every tag either way, and nothing here can produce an element the caller did not write.
    for (const piece of snippet.split(/<\/?mark\s*>/i)) {
        if (piece.length > 0) {
            segments.push({ text: decodeEntities(piece), marked });
        }
        marked = !marked;
    }
    return segments;
}
