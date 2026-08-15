/**
 * Finding text in a PDF, with no pdf.js and no DOM in sight.
 *
 * The same matcher answers two questions that must never disagree: *how many hits are in this
 * document* (asked of the text extracted page by page, before anything is drawn) and *where on this
 * page is hit number three* (asked of the text layer pdf.js rendered). Both callers join a page's
 * text items the same way — the raw `str` values, no separator between them — so a character offset
 * means the same thing in either place and "the fourth hit" is the same hit on both sides.
 *
 * Ported from the volz-tool's reader, which had already paid for learning this.
 */

/** A match as a half-open character range `[start, end)` in one page's text. */
export interface TextMatch {
    start: number;
    end: number;
}

/** The part of a match that falls inside one text item, in that item's own offsets. */
export interface ItemRange {
    itemIndex: number;
    from: number;
    to: number;
}

/**
 * Joins a page's text items into one searchable string and records where each item started.
 * `starts[i]` is item `i`'s offset, with a trailing sentinel so `starts[i + 1]` is always there.
 */
export function joinTextItems(items: readonly string[]): { text: string; starts: number[] } {
    const starts: number[] = new Array(items.length + 1);
    let text = "";
    for (let index = 0; index < items.length; index += 1) {
        starts[index] = text.length;
        text += items[index];
    }
    starts[items.length] = text.length;
    return { text, starts };
}

/**
 * Every non-overlapping occurrence of `query`, case-insensitively.
 *
 * `toLowerCase` can change a string's length — ẞ becomes ss — and where it does, the offsets this
 * returns would point at the wrong characters. It is left alone anyway: the alternative is a
 * locale-aware collator that cannot report offsets at all, and the failure is a highlight box a
 * character wide in the rare document that mixes the two.
 */
export function findMatches(text: string, query: string): TextMatch[] {
    const needle = query.trim().toLowerCase();
    if (!needle) {
        return [];
    }
    const haystack = text.toLowerCase();
    const matches: TextMatch[] = [];
    for (let from = 0; ;) {
        const start = haystack.indexOf(needle, from);
        if (start === -1) {
            break;
        }
        matches.push({ start, end: start + needle.length });
        from = start + needle.length;
    }
    return matches;
}

/**
 * Splits a match into the per-item slices it covers, so a painter can build one DOM range per text
 * item. A word broken across two items — which is most of them, in a PDF — is two ranges and two
 * boxes, and that is also what it looks like on the page.
 */
export function matchItemRanges(match: TextMatch, starts: readonly number[]): ItemRange[] {
    const ranges: ItemRange[] = [];
    for (let index = 0; index < starts.length - 1; index += 1) {
        const itemStart = starts[index];
        const itemEnd = starts[index + 1];
        if (itemEnd <= match.start) {
            continue;
        }
        if (itemStart >= match.end) {
            break;
        }
        ranges.push({
            itemIndex: index,
            from: Math.max(match.start, itemStart) - itemStart,
            to: Math.min(match.end, itemEnd) - itemStart
        });
    }
    return ranges;
}
