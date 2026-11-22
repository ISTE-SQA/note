import type { Block, DocumentAst, Inline } from "./ast.js";
import { toAst } from "./ast.js";

/**
 * The §5 text projection: what the agent reads, what the search index tokenises, what a title is
 * derived from. It runs on the server with no browser in the loop (D2), which is the whole reason
 * this package is pure.
 *
 * An embed contributes nothing. The server knows the target's title and resolves it separately when
 * it wants one; inventing text here would put a stale copy of another container's title into the
 * index, and rendering an id would put a uuid into the agent's context.
 */

const TITLE_LIMIT = 120;

/** The §5 plain-text projection of a markdown source, blocks separated by a blank line. See the module comment. */
export function toPlainText(source: string): string {
    return blocksToText(toAst(source).blocks);
}

function blocksToText(blocks: readonly Block[]): string {
    return blocks
        .map(blockToText)
        .filter((text) => text.length > 0)
        .join("\n\n");
}

function blockToText(block: Block): string {
    switch (block.kind) {
        case "paragraph":
        case "heading":
            return inlinesToText(block.children);
        case "blockquote":
            return blocksToText(block.children);
        case "list":
            return block.items
                .map((item) => blocksToText(item.children).split("\n\n").join("\n"))
                .filter((text) => text.length > 0)
                .join("\n");
        case "code":
            return block.value.replace(/\n+$/, "");
        case "embed":
        case "thematicBreak":
            return "";
    }
}

/** The words of a run of inline nodes, with the markup dropped. Shared with `sections.ts`. */
export function inlinesToText(inlines: readonly Inline[]): string {
    let text = "";
    for (const inline of inlines) {
        switch (inline.kind) {
            case "text":
                text += inline.value;
                break;
            case "strong":
            case "emphasis":
            case "strike":
            case "link":
                text += inlinesToText(inline.children);
                break;
            case "code":
                text += inline.value;
                break;
            case "image":
                text += inline.alt;
                break;
            // The character, not the name: a title reads `🚀 Launch`, and the agent is not handed
            // punctuation to decode.
            case "emoji":
                text += inline.char;
                break;
            // ISO, in UTC: the reader of this has no clock to draw it in — the agent, search, a title
            // made on the server — and a format with a weekday in it would be the server's time zone.
            case "timestamp":
                text += new Date(inline.time).toISOString();
                break;
            // A line of its own in the words as well: the agent and search read a message as it was written.
            case "break":
                text += "\n";
                break;
            case "embed":
                break;
        }
    }
    return text;
}

/**
 * The document's title, as the server maintains it: the first heading, else the opening of the first
 * paragraph. Null means the document has no text yet — the caller decides what an untitled container
 * is called, because that is a product decision and differs between documents, mails and chats.
 */
export function deriveTitle(source: string): string | null {
    const ast: DocumentAst = toAst(source);
    for (const block of ast.blocks) {
        if (block.kind === "heading") {
            const text = inlinesToText(block.children).trim();
            if (text.length > 0) {
                return truncate(text);
            }
        }
    }
    for (const block of ast.blocks) {
        if (block.kind === "paragraph") {
            const text = inlinesToText(block.children).replace(/\s+/g, " ").trim();
            if (text.length > 0) {
                return truncate(text);
            }
        }
    }
    return null;
}

/** Cuts on a word boundary and says so with an ellipsis, so a title never looks merely misspelt. */
function truncate(text: string): string {
    if (text.length <= TITLE_LIMIT) {
        return text;
    }
    const head = text.slice(0, TITLE_LIMIT);
    const lastSpace = head.lastIndexOf(" ");
    return `${(lastSpace > TITLE_LIMIT / 2 ? head.slice(0, lastSpace) : head).trimEnd()}…`;
}
