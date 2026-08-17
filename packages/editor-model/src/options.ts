/**
 * `{key=value,…}` — the option list an embed carries, and now a picture too.
 *
 * The syntax was already there for embeds (`!embed[<id>]{mode=embed}`) and it earns its keep twice
 * over here, because the second thing anybody wants to say about something in a document is how wide
 * it should be. One matcher and one reader, so an option list means the same thing wherever it is
 * written and so a key that one construct understands cannot be parsed differently by another.
 *
 * ## A width is a percentage, and there is deliberately no pixel form
 *
 * The same document is read in a pane, in a split pane, in a chat message, in a mail, and on a page
 * of a PDF. A width in pixels is a number that was true of the window somebody happened to have open
 * when they dragged it: 640px is two thirds of a document and four times a phone. A percentage is a
 * statement about the *layout* — "half the width of whatever this is in" — and it survives every one
 * of those surfaces without anybody having to think about it.
 *
 * The floor is 10%, which is small enough to be a deliberate choice and large enough to still be
 * grabbable by the handle that set it. The ceiling is 100%, because there is no such thing as wider
 * than the page.
 */

/** Beyond this a `{` is a brace somebody typed, not the start of an option list. */
const OPTION_WINDOW = 256;

export interface OptionTail {
    /** Offset just past the closing brace, relative to the string that was matched. */
    to: number;
    /** The inner span, excluding the braces. */
    innerFrom: number;
    innerTo: number;
}

/**
 * An option list at `pos`, or null.
 *
 * An unterminated brace is not one: the half-typed state is the common one in a live editor, and
 * swallowing the rest of the paragraph while somebody is still typing the closing `}` would make the
 * text flicker between two documents. A newline inside rules it out for the same reason a link's
 * destination cannot span lines.
 */
export function matchOptions(text: string, pos: number): OptionTail | null {
    if (text[pos] !== "{") {
        return null;
    }
    const close = text.indexOf("}", pos + 1);
    if (close < 0 || close - pos > OPTION_WINDOW) {
        return null;
    }
    const inner = text.slice(pos + 1, close);
    if (inner.includes("\n")) {
        return null;
    }
    return { to: close + 1, innerFrom: pos + 1, innerTo: close };
}

/** Options are `key=value` pairs; unknown keys are ignored so older clients survive new ones. */
export function readOptions(options: string): Map<string, string> {
    const values = new Map<string, string>();
    for (const part of options.split(",")) {
        const eq = part.indexOf("=");
        if (eq >= 0) {
            values.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
        }
    }
    return values;
}

/** Small enough to be obviously deliberate, large enough that the handle that set it can be grabbed. */
export const MIN_WIDTH = 10;

/**
 * The `width` option, as a whole percentage, or undefined when there is none or it is nonsense.
 *
 * A `%` sign is accepted and dropped: it is what a person writing this by hand would type, and
 * refusing it would be a rule with no purpose. Anything else — a pixel count, a fraction, a word — is
 * not a width this understands, and the answer to not understanding an option is to ignore it.
 */
export function readWidth(values: Map<string, string>): number | undefined {
    const raw = values.get("width");
    if (raw === undefined) {
        return undefined;
    }
    const number = Number.parseFloat(raw.endsWith("%") ? raw.slice(0, -1) : raw);
    if (!Number.isFinite(number)) {
        return undefined;
    }
    return Math.min(100, Math.max(MIN_WIDTH, Math.round(number)));
}

/**
 * A width option list written after a picture — `![alt](src){width=60}` — at `pos`, or null.
 *
 * It is read *only* when it names a width, and that restriction is the whole design. Markdown has no
 * attribute syntax, so this is an addition to the dialect however it is spelled, and the narrowest
 * possible form of it is one that leaves every brace nobody meant as an option exactly where it is:
 * `![a](b){citation needed}` is a picture followed by two words, and stays that way.
 */
export function widthTail(source: string, pos: number): { to: number; width: number } | null {
    const tail = matchOptions(source, pos);
    if (!tail) {
        return null;
    }
    const width = readWidth(readOptions(source.slice(tail.innerFrom, tail.innerTo)));
    return width === undefined ? null : { to: tail.to, width };
}

/** Writes one back. Empty when there is nothing to say, so nothing is appended to a plain picture. */
export function encodeWidth(width: number | undefined): string {
    return width === undefined ? "" : `{width=${width}}`;
}
