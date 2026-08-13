/**
 * The one line of a mail that a list can show without opening it.
 *
 * A folder's list is drawn from `config` alone (`mirror.ts`) — that is what lets fifty threads be
 * listed without fetching fifty bodies — so the snippet has to be computed once, here, at the moment
 * the body is already in hand, and stored beside the headers.
 *
 * What comes out is **plain text, not markdown**. The list draws it as one clipped line, so a `#` or a
 * `[label](url)` in it is noise at best; and the source is a mail, which means the markdown was itself
 * converted from whatever HTML the sender's client emitted and is full of link syntax nobody typed.
 */

/** Lines that are quoted reply text: what a snippet must skip to say anything about *this* message. */
function isQuote(line: string): boolean {
    return line.startsWith(">");
}

/**
 * Lines that carry no words — a horizontal rule, an image with no alt text, a lone link reference.
 * A snippet made of these says nothing, and mail (especially newsletters) opens with several.
 */
function isFurniture(line: string): boolean {
    return line.length === 0 || /^([-*_=]{3,}|!\[]\([^)]*\)|\[[^\]]*]:\s*\S+)$/.test(line);
}

/** Markdown decoration removed, leaving the words. Deliberately not a parser: this is one line. */
function plain(line: string): string {
    return (
        line
            // Quote markers go first: a message that is nothing but quotes falls back to them below, and
            // reading "> Shall we say 12:30?" in a list row shows the reader the syntax rather than the ask.
            .replace(/^(>\s*)+/, "")
            .replace(/^#{1,6}\s+/, "")
            .replace(/^\s*[-*+]\s+/, "")
            .replace(/^\s*\d+\.\s+/, "")
            .replace(/!\[([^\]]*)]\([^)]*\)/g, "$1")
            .replace(/\[([^\]]*)]\([^)]*\)/g, "$1")
            .replace(/`{1,3}([^`]*)`{1,3}/g, "$1")
            .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, "$1")
            .replace(/\s+/g, " ")
            .trim()
    );
}

/**
 * A message's opening words, as one line of at most `limit` characters.
 *
 * Quoted text is skipped rather than included: a reply that says "yes, agreed" above four hundred
 * lines of what it answers is a list row that reads as the *previous* message, which is the one thing
 * a preview must never do. If a message is nothing but quotes — a bare forward — the quotes are used,
 * because saying nothing would be worse.
 */
export function previewOf(markdown: string, limit = 200): string {
    const lines = markdown.split("\n").map((line) => line.trim());
    const said = lines.filter((line) => !isFurniture(line) && !isQuote(line));
    const source = said.length > 0 ? said : lines.filter((line) => !isFurniture(line));

    let text = "";
    for (const line of source) {
        const words = plain(line);
        if (words.length === 0) {
            continue;
        }
        text = text.length === 0 ? words : `${text} ${words}`;
        if (text.length >= limit) {
            break;
        }
    }

    if (text.length <= limit) {
        return text;
    }
    const cut = text.slice(0, limit);
    // A cut that already landed between two words keeps every word it has; backtracking there would
    // drop a whole word for nothing. Otherwise it retreats to the last space, unless that space is so
    // far back that obeying it would cost most of the line — then the word is broken instead.
    if (text[limit] === " ") {
        return `${cut.trimEnd()}…`;
    }
    const space = cut.lastIndexOf(" ");
    return `${(space > limit - 20 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
