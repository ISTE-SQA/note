import { parseMarkdown } from "./dialect.js";

/**
 * Turning inline formatting on and off over a range of markdown (§7.1).
 *
 * It is here, in the pure package, and not in the editor, because the interesting part is not the
 * toolbar — it is what "make this bold" means when the selection does not line up with what is
 * already there. Inserting `**` at each end covers exactly one case and corrupts several: over a word
 * that is already bold it produces `****word****`, which markdown renders as literal asterisks; over
 * `a **b** c` it produces `**a **b** c**`, which renders as three fragments in the wrong weights;
 * and inside a bold word it produces an unbalanced pair that swallows the rest of the paragraph.
 *
 * So the source is **parsed** and the answer comes from the tree:
 *
 * - a selection **inside** a span of that format takes the format off, splitting the span so the
 *   parts on either side of the selection keep it (`**abc**` with `b` selected → `**a**b**c**`);
 * - a selection that **contains** spans of that format absorbs them: the markers inside are removed
 *   before the whole is wrapped, which is the only way to get one span rather than a nest;
 * - and the wrap never includes the whitespace at the edges of the selection, because ` ** bold **`
 *   is not emphasis in any markdown implementation — it is asterisks with spaces around them.
 *
 * The result is one replacement over one region, and where the selection should sit afterwards. One
 * region rather than a set of edits because a CRDT applies these as a splice and a person undoes them
 * as one action: "make it bold" is a single thing that happened.
 */

export type InlineFormat = "strong" | "emphasis" | "strikethrough" | "code";

const MARKERS: Record<InlineFormat, string> = {
    strong: "**",
    emphasis: "*",
    strikethrough: "~~",
    code: "`"
};

/** The lezer node each format parses to. */
const NODES: Record<InlineFormat, string> = {
    strong: "StrongEmphasis",
    emphasis: "Emphasis",
    strikethrough: "Strikethrough",
    code: "InlineCode"
};

export interface FormatEdit {
    /** The region to replace — never wider than the construct that had to be rewritten. */
    from: number;
    to: number;
    insert: string;
    /** Where the selection goes afterwards, in the coordinates of the *new* document. */
    select: { from: number; to: number };
}

interface Span {
    from: number;
    to: number;
}

/** The innermost span of this format that contains the whole range, if there is one. */
function enclosing(source: string, from: number, to: number, format: InlineFormat): Span | null {
    const name = NODES[format];
    const cursor = parseMarkdown(source).cursor();
    let best: Span | null = null;
    do {
        if (cursor.name === name && cursor.from <= from && cursor.to >= to) {
            if (!best || cursor.to - cursor.from < best.to - best.from) {
                best = { from: cursor.from, to: cursor.to };
            }
        }
    } while (cursor.next());
    return best;
}

/** Every span of this format that lies entirely inside the range, outermost first. */
function contained(source: string, from: number, to: number, format: InlineFormat): Span[] {
    const name = NODES[format];
    const spans: Span[] = [];
    const cursor = parseMarkdown(source).cursor();
    do {
        if (cursor.name === name && cursor.from >= from && cursor.to <= to) {
            // Outermost only: the markers of a nested span go with its parent's text, and removing
            // both would take four markers out of a construct that has two.
            if (!spans.some((span) => span.from <= cursor.from && span.to >= cursor.to)) {
                spans.push({ from: cursor.from, to: cursor.to });
            }
        }
    } while (cursor.next());
    return spans;
}

/** The text of a range with the markers of every contained span of this format taken out. */
function withoutMarkers(source: string, from: number, to: number, format: InlineFormat): string {
    const width = MARKERS[format].length;
    const cuts: Span[] = [];
    for (const span of contained(source, from, to, format)) {
        cuts.push({ from: span.from, to: span.from + width }, { from: span.to - width, to: span.to });
    }
    cuts.sort((left, right) => left.from - right.from);

    let text = "";
    let at = from;
    for (const cut of cuts) {
        text += source.slice(at, cut.from);
        at = cut.to;
    }
    return text + source.slice(at, to);
}

/** Which of the formats the range already has. What a toolbar lights its buttons from. */
export function activeFormats(source: string, from: number, to: number): InlineFormat[] {
    const formats: InlineFormat[] = ["strong", "emphasis", "strikethrough", "code"];
    return formats.filter((format) => enclosing(source, from, to, format) !== null);
}

/**
 * The edit that turns `format` on over the range, or off if it is already on.
 *
 * A collapsed selection is meaningful in both directions: inside a formatted span it takes the format
 * off the whole span, and outside one it opens an empty pair with the caret between the markers, so
 * that "bold, then type" works the way it does everywhere else.
 */
export function toggleFormat(source: string, from: number, to: number, format: InlineFormat): FormatEdit {
    const marker = MARKERS[format];
    const span = enclosing(source, from, to, format);

    if (span && from === to) {
        // A caret rather than a selection: there is no piece to split around, and splitting at the
        // caret would produce `**he****llo**` — two spans and an empty one. The whole span comes off,
        // which is what "put the cursor in a bold word and press bold" means everywhere else.
        const inner = source.slice(span.from + marker.length, span.to - marker.length);
        const caret = from - marker.length;
        return { from: span.from, to: span.to, insert: inner, select: { from: caret, to: caret } };
    }

    if (span) {
        const innerFrom = span.from + marker.length;
        const innerTo = span.to - marker.length;
        const head = Math.min(Math.max(from, innerFrom), innerTo);
        const tail = Math.max(Math.min(to, innerTo), innerFrom);
        const before = wrap(source.slice(innerFrom, head), marker);
        const middle = source.slice(head, tail);
        const after = wrap(source.slice(tail, innerTo), marker);
        const selectFrom = span.from + before.length;
        return {
            from: span.from,
            to: span.to,
            insert: before + middle + after,
            select: { from: selectFrom, to: selectFrom + middle.length }
        };
    }

    const raw = withoutMarkers(source, from, to, format);
    const leading = /^\s*/.exec(raw)![0];
    const trailing = raw.length > leading.length ? /\s*$/.exec(raw)![0] : "";
    const core = raw.slice(leading.length, raw.length - trailing.length);
    if (core === "") {
        // Nothing to wrap: open the pair and leave the caret inside it.
        const caret = from + marker.length;
        return { from, to, insert: `${marker}${marker}`, select: { from: caret, to: caret } };
    }
    const selectFrom = from + leading.length + marker.length;
    return {
        from,
        to,
        insert: `${leading}${marker}${core}${marker}${trailing}`,
        select: { from: selectFrom, to: selectFrom + core.length }
    };
}

/** Re-wraps a piece that survived an unwrap, unless it is empty or nothing but spaces. */
function wrap(text: string, marker: string): string {
    return text.trim() === "" ? text : `${marker}${text}${marker}`;
}
