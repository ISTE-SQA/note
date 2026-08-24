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
