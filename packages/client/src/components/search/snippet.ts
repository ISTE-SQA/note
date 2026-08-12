/**
 * Turning a `ts_headline` snippet into something that can be rendered without `v-html`.
 *
 * The server owns the escaping: it wraps the matching words in `<mark>` and escapes everything else,
 * so what arrives is, by contract, safe HTML. This module does not take that contract on trust. The
 * body of a hit is user-authored content, the snippet is the one place it reaches the shell's DOM, and
 * a single escaping bug at the far end would otherwise be script execution in the shell's origin —
 * where the access token lives. So the string is never parsed as markup: it is split on the `<mark>`
 * markers we asked for, and every other character comes out as text, to be put in a text node by the
 * caller, where markup is text and nothing else.
 *
 * Escaping is therefore owned at both ends on purpose: the server escapes because it produces HTML,
 * and this side ignores markup because it renders text.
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
