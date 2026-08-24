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
