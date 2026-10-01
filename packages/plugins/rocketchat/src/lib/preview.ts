import { toAst, type Block, type Inline } from "@note/editor-model";
import { fromRocketChat } from "./outbound.js";

/**
 * A message as the words a room's row shows under its name: one line, nothing that is not prose.
 *
 * The row used to show RocketChat's `msg` as it was stored, which is markup written for a renderer and
 * not for a line of text. A reply that quoted something began with `[ ](https://chat.example/channel/
 * general?msg=Xk3…)` — a quote, in RocketChat, is a link to a message with no text — and on a phone's
 * two-line row that URL was most of what showed; a shared link was its whole address; `*bold*` came
 * with its asterisks and `:tada:` as the word. So the text goes through the same reading the
 * transcript gives it (RocketChat's dialect to ours, then the platform's parser) and comes out as what
 * a person would read aloud:
 *
 * - a **quote** says nothing here: it is somebody else's words, and the reply is what is new;
 * - a **link** is its words, and a **bare address** is dropped — unless it is all the message is, in
 *   which case the row names the site it points to, which is the one part of it a reader can use;
 * - an **embed** is nothing, as it is in every text projection (`toPlainText`);
 * - **emphasis** is its text and an `:emoji:` is the character;
 * - a **quoted block** (`> …`) is dropped when anything else was said, for the same reason as a quote.
 *
 * Pure, and in `src/lib`, because two places need it and they must agree: the service, which stores
 * the row's line capped at 140 characters and so has to cap the words rather than the markup, and the
 * rail, which draws lines the service stored before this existed.
 */
export function previewText(message: string): string {
    const blocks = toAst(fromRocketChat(message)).blocks;
    const hosts: string[] = [];
    const said = oneLine(blocks.filter((block) => block.kind !== "blockquote").map((block) => blockText(block, hosts)));
    if (said) {
        return said;
    }
    const quoted = oneLine(blocks.map((block) => blockText(block, hosts)));
    return quoted || [...new Set(hosts)].join(", ");
}

function oneLine(parts: string[]): string {
    return parts.join(" ").replace(/\s+/gu, " ").trim();
}

function blockText(block: Block, hosts: string[]): string {
    switch (block.kind) {
        case "paragraph":
        case "heading":
            return inlineText(block.children, hosts);
        case "blockquote":
            return block.children.map((child) => blockText(child, hosts)).join(" ");
        case "list":
            return block.items.map((item) => item.children.map((child) => blockText(child, hosts)).join(" ")).join(" ");
        case "code":
            return block.value;
        case "embed":
        case "thematicBreak":
            return "";
    }
}

function inlineText(inlines: readonly Inline[], hosts: string[]): string {
    let text = "";
    for (const inline of inlines) {
        switch (inline.kind) {
            case "text":
            case "code":
                text += inline.value;
                break;
            case "strong":
            case "emphasis":
            case "strike":
                text += inlineText(inline.children, hosts);
                break;
            case "link": {
                const words = inlineText(inline.children, hosts);
                const host = bareAddress(inline.href, words);
                if (host !== undefined) {
                    if (host) {
                        hosts.push(host);
                    }
                } else {
                    text += words;
                }
                break;
            }
            case "image":
                text += inline.alt;
                break;
            case "emoji":
                text += inline.char;
                break;
            case "break":
                text += " ";
                break;
            // An embed is a container drawn in place, and a timestamp is drawn in the reader's own
            // zone — neither has words a line of text can carry on the server that stores it.
            case "embed":
            case "timestamp":
                break;
        }
    }
    return text;
}

/**
 * The site a link points to when its words are only its own address — a URL pasted as it was, which
 * is what an autolink is — and `undefined` for a link somebody gave words to. An empty host means the
 * link was a bare address of no site worth naming.
 */
function bareAddress(href: string, words: string): string | undefined {
    if (!/^https?:\/\//i.test(href)) {
        return undefined;
    }
    // A quote: a link to a message, with nothing to say for itself and no site worth naming.
    if (/[?&]msg=/.test(href) && !words.trim()) {
        return "";
    }
    const bare = (value: string) =>
        value
            .trim()
            .replace(/^https?:\/\//i, "")
            .replace(/\/$/, "");
    if (words.trim() && bare(words) !== bare(href)) {
        return undefined;
    }
    try {
        return new URL(href).hostname.replace(/^www\./, "");
    } catch {
        return "";
    }
}
