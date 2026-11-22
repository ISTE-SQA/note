import type { SyntaxNode, Tree } from "@lezer/common";
import type { MarkdownConfig, MarkdownExtension, MarkdownParser } from "@lezer/markdown";
import { Autolink, parser, Strikethrough, TaskList } from "@lezer/markdown";
import { EMOJI_NAME_LIMIT, matchShortcode } from "./emoji.js";
import { matchOptions } from "./options.js";
import { matchTimestamp, TIMESTAMP_LIMIT } from "./timestamp.js";
import { idSchema } from "@note/protocol";

/**
 * One markdown dialect for the whole product (ADR 0001). The editor's decorations, the read-only
 * renderer, the export projection and the server's title/search/text jobs all parse with the parser
 * built here; a second dialect anywhere means the editor and the search index slowly disagree about
 * what a document says.
 *
 * Beyond GFM the dialect has three additions — the embed, the emoji shortcode and RocketChat's
 * timestamp — because every addition is a compatibility commitment to documents already stored.
 */

/** `!embed[<containerId>]` with an optional `{key=value,…}` tail. */
const EMBED_OPEN = "!embed[";
const EXCLAMATION = 33;

/**
 * An embed is at most an opener, a uuid, and a short option list. Bounding the lookahead keeps the
 * inline parser O(1) per `!` instead of slicing the rest of the paragraph on every exclamation mark.
 */
const EMBED_WINDOW = EMBED_OPEN.length + 64 + 2 + 256;

export interface EmbedMatch {
    /** Offset just past the whole construct, relative to the string that was matched. */
    to: number;
    targetFrom: number;
    targetTo: number;
    /** Inner span of the option list, excluding the braces. Empty and equal when there is none. */
    optionsFrom: number;
    optionsTo: number;
}

/**
 * Recognises an embed at `pos`. Shared by the inline parser and by `decodeEmbed`, so a string that
 * decodes is by construction a string the document parser sees as an embed.
 *
 * Anything that is not a well-formed container id is not an embed: `!embed[../etc/passwd]` is
 * ordinary text, which keeps the syntax from being a way to smuggle arbitrary strings into
 * `container_reference` server-side.
 */
export function matchEmbed(text: string, pos: number): EmbedMatch | null {
    if (!text.startsWith(EMBED_OPEN, pos)) {
        return null;
    }
    const targetFrom = pos + EMBED_OPEN.length;
    const targetTo = text.indexOf("]", targetFrom);
    if (targetTo < 0 || !idSchema.safeParse(text.slice(targetFrom, targetTo)).success) {
        return null;
    }

    let to = targetTo + 1;
    let optionsFrom = to;
    let optionsTo = to;
    // The same matcher a picture's `{width=…}` uses, so an option list means one thing in this
    // dialect. An unterminated brace is not one, which is what leaves a half-typed embed as a bare
    // embed followed by literal text instead of swallowing the rest of the paragraph.
    const tail = matchOptions(text, to);
    if (tail) {
        optionsFrom = tail.innerFrom;
        optionsTo = tail.innerTo;
        to = tail.to;
    }
    return { to, targetFrom, targetTo, optionsFrom, optionsTo };
}

/**
 * Embeds are inline nodes only. Whether one renders as a block is a question about its surroundings
 * (`isBlockLevelEmbed`), not about its syntax, so there is no second block parser to keep in step.
 */
export const Embed: MarkdownConfig = {
    defineNodes: [{ name: "Embed" }, { name: "EmbedTarget" }, { name: "EmbedOptions" }],
    parseInline: [
        {
            name: "Embed",
            // Before `Image` so that a future `![…]`-shaped syntax can never claim `!embed[` first.
            before: "Image",
            parse(cx, next, pos) {
                if (next !== EXCLAMATION) {
                    return -1;
                }
                const window = cx.slice(pos, Math.min(cx.end, pos + EMBED_WINDOW));
                const match = matchEmbed(window, 0);
                if (!match) {
                    return -1;
                }
                const children = [cx.elt("EmbedTarget", pos + match.targetFrom, pos + match.targetTo)];
                if (match.optionsTo > match.optionsFrom) {
                    children.push(cx.elt("EmbedOptions", pos + match.optionsFrom, pos + match.optionsTo));
                }
                return cx.addElement(cx.elt("Embed", pos, pos + match.to, children));
            }
        }
    ]
};

/**
 * `:tada:` — an emoji by the name RocketChat gives it (`emoji.ts`).
 *
 * The dialect's second addition, and the one that costs nothing in compatibility: a shortcode is
 * what RocketChat and GitHub already write, and a renderer that does not know it prints the name,
 * which is still legible. Only names in the table parse, so `12:30:45` and `a::b` stay text.
 *
 * A leaf, with no children: the name is a word nobody edits a letter of, so the editor either shows
 * the whole source (the line under the cursor) or the whole character.
 */
export const EmojiShortcode: MarkdownConfig = {
    defineNodes: [{ name: "Emoji" }],
    parseInline: [
        {
            name: "Emoji",
            parse(cx, next, pos) {
                if (next !== COLON) {
                    return -1;
                }
                const window = cx.slice(pos, Math.min(cx.end, pos + EMOJI_NAME_LIMIT + 2));
                const match = matchShortcode(window, 0);
                return match ? cx.addElement(cx.elt("Emoji", pos, pos + match.to)) : -1;
            }
        }
    ]
};

const COLON = 58;

/**
 * `<t:1758441600:R>` — a moment, drawn in the reader's clock (`timestamp.ts`).
 *
 * The dialect's third addition, and RocketChat's syntax for the same reason the emoji is: a chat
 * composer here writes what RocketChat reads. Before `HTMLTag` so that nothing else can claim the `<`;
 * nothing would today — a one-letter scheme is not an autolink, and `t:` is not a tag name.
 *
 * A leaf, like the emoji: the line being edited shows the source, every other line the words.
 */
export const Timestamp: MarkdownConfig = {
    defineNodes: [{ name: "Timestamp" }],
    parseInline: [
        {
            name: "Timestamp",
            before: "HTMLTag",
            parse(cx, next, pos) {
                if (next !== LESS_THAN) {
                    return -1;
                }
                const match = matchTimestamp(cx.slice(pos, Math.min(cx.end, pos + TIMESTAMP_LIMIT)), 0);
                return match ? cx.addElement(cx.elt("Timestamp", pos, pos + match.to)) : -1;
            }
        }
    ]
};

const LESS_THAN = 60;

/**
 * Indented code is removed from the dialect.
 *
 * It is the one CommonMark block that has no syntax of its own — four spaces, which is also how a
 * person indents a wrapped list item, a continuation line, or a paragraph they are lining up by eye.
 * Every one of those turns silently into a grey monospace box, and there is no mark on screen to
 * point at and delete. Fenced code says what it is, so nothing is lost but the accidents.
 *
 * Existing documents are unaffected in the only way that matters: the text is still there, and now
 * renders as the paragraph it looks like.
 */
const NoIndentedCode: MarkdownExtension = { remove: ["IndentedCode"] };

/**
 * A quote ends at the first line that does not start with `>`.
 *
 * CommonMark lets a paragraph inside a quote run on through the lines after it, marker or not
 * ("lazy continuation"), so `>test` followed by `test` quotes both lines. That is a rule for hard-wrapped
 * prose, where one sentence spans several lines. Here a line break is meant: a chat message replying
 * under a quote is the common case, and RocketChat — which shares this syntax with our composer —
 * quotes only the marked line. The two have to agree, or a message reads differently in each.
 *
 * Lists keep their lazy continuation; only an unclosed quote among the blocks the line failed to
 * continue ends the paragraph.
 */
const NoLazyQuote: MarkdownConfig = {
    parseBlock: [
        {
            name: "NoLazyQuote",
            leaf: () => null,
            // Each quote the line continues left a `QuoteMark` on it, so fewer marks than open quotes
            // means at least one of them was not continued — the lazy line.
            endLeaf(cx, line) {
                let open = 0;
                for (let depth = 0; depth < cx.depth; depth++) {
                    if (cx.parentType(depth).name === "Blockquote") {
                        open++;
                    }
                }
                if (open === 0) {
                    return false;
                }
                const quoteMark = cx.parser.nodeSet.types.find((type) => type.name === "QuoteMark");
                return line.markers.filter((marker) => marker.type === quoteMark?.id).length < open;
            }
        }
    ]
};

/**
 * GFM tables are not in the dialect either, and that is a bigger decision than it looks.
 *
 * A table is a container type (`table@1`). Its cells hold arbitrary content — a newline, a pipe, a
 * backtick, another container — because a cell is a CRDT list of blocks rather than a run of text
 * between two delimiters. The markdown table cannot hold any of that: `|` is structural, so every
 * pipe in a cell has to be escaped, a cell cannot contain a line break at all, and the column widths
 * are whitespace that a collaborative edit immediately ruins.
 *
 * Supporting both would mean two things called "table" that behave differently, and a user picking
 * between them by remembering which one they made. So there is one, and `| a | b |` is prose.
 *
 * Pipe syntax survives as an *import* format only: `table-import.ts` recognises it in the text,
 * builds a real container from it and replaces it with an embed. Pasting from a browser, from Word or
 * from a document written before the container type existed still gives a table — it just gives the
 * real one. Nothing here parses it, which is what makes that conversion the only path.
 */

/** GFM minus indented code, tables and lazy quote continuation, plus the embed, emoji and timestamp. Subset it for a smaller surface (chat compose). */
export const noteMarkdownExtensions: MarkdownExtension[] = [
    TaskList,
    Strikethrough,
    Autolink,
    Embed,
    EmojiShortcode,
    Timestamp,
    NoIndentedCode,
    NoLazyQuote
];

export const noteMarkdownParser: MarkdownParser = parser.configure(noteMarkdownExtensions);

/** Parses source with {@link noteMarkdownParser}, the full dialect. The one parse every projection starts from. */
export function parseMarkdown(source: string): Tree {
    return noteMarkdownParser.parse(source);
}

/**
 * True when the embed is the only content of its paragraph, which is what makes it render as a block
 * rather than inline. The rule is positional on purpose: the same syntax node means "a card here" or
 * "a chip in this sentence" depending only on whether the user gave it a line of its own.
 */
export function isBlockLevelEmbed(embed: SyntaxNode, source: string): boolean {
    const parent = embed.parent;
    if (!parent || parent.name !== "Paragraph") {
        return false;
    }
    return (
        source.slice(parent.from, embed.from).trim().length === 0 &&
        source.slice(embed.to, parent.to).trim().length === 0
    );
}

/**
 * Whether this embed is the only thing on its line — which is what the *editor* means by a block
 * embed, and is a different question from {@link isBlockLevelEmbed}.
 *
 * The two come apart on consecutive embeds. Markdown joins lines with no blank between them into one
 * paragraph, so two tables stacked directly on top of each other are a single `Paragraph` holding two
 * `Embed`s: neither is alone in its paragraph, though each is alone on its line. Live preview replaces
 * them **per line**, so the reader sees two cards — and anything asking the paragraph question sees
 * neither of them as a block. That is what made a stacked table impossible to drag: it had a grip,
 * because the widget draws one for itself, and no entry in the list of draggable blocks behind it.
 *
 * Which question is right depends on the caller. `ast.ts` turns a whole paragraph into one embed
 * block, so it has to know the paragraph holds nothing else. The editor decorates and drags lines, so
 * it asks this one instead.
 *
 * The line is clipped to the paragraph so the markers of the block that contains it — a list item's
 * `-`, a quote's `>` — do not count as something else on the line; they are outside the paragraph.
 */
export function embedFillsItsLine(embed: SyntaxNode, source: string): boolean {
    const parent = embed.parent;
    if (!parent || parent.name !== "Paragraph") {
        return false;
    }
    const lineStart = Math.max(parent.from, source.lastIndexOf("\n", embed.from - 1) + 1);
    const nextBreak = source.indexOf("\n", embed.to);
    const lineEnd = Math.min(parent.to, nextBreak === -1 ? source.length : nextBreak);
    return (
        source.slice(lineStart, embed.from).trim().length === 0 && source.slice(embed.to, lineEnd).trim().length === 0
    );
}
