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
    const reading: Reading = { hosts: [], lineBreak: " ", embed: () => "" };
    const said = oneLine(
        blocks.filter((block) => block.kind !== "blockquote").map((block) => blockText(block, reading))
    );
    if (said) {
        return said;
    }
    const quoted = oneLine(blocks.map((block) => blockText(block, reading)));
    return quoted || [...new Set(reading.hosts)].join(", ");
}

/**
 * A message as the text a **notification** shows: {@link previewText}'s reading, with its lines kept
 * and its embeds named.
 *
 * A workflow's Notify step and everything that draws one — the bell, the desktop, the phone — show a
 * body as plain text, and a trigger handed them RocketChat's `msg` as it was stored: `*bold*` with its
 * asterisks, `:grin:` as the word, and a reply that quoted something opening on the quote's URL. The
 * row under a room's name stopped doing that long ago; this is the same reading for the other place a
 * message is read out of context. Two differences, both because a notification has room a row does
 * not: paragraphs and list items stay on lines of their own, and an embed is its title in brackets
 * rather than nothing — "[Budget]" says there was a table, where nothing at all made a message sent
 * from Note with only a table in it read as empty.
 *
 * `markdown` is this platform's dialect — what was written in Note, or RocketChat's text already
 * through `fromRocketChat`. `titleOf` names an embedded container; one it cannot name is left out.
 */
export function readableText(markdown: string, titleOf: (containerId: string) => string | undefined): string {
    const blocks = toAst(markdown).blocks;
    const reading: Reading = {
        hosts: [],
        lineBreak: "\n",
        embed: (containerId) => {
            const title = titleOf(containerId)?.trim();
            return title ? `[${title}]` : "";
        }
    };
    const lines = (picked: Block[]) =>
        picked
            .map((block) => blockText(block, reading))
            .flatMap((text) => text.split("\n"))
            .map((line) => line.replace(/\s+/gu, " ").trim())
            .filter(Boolean)
            .join("\n");
    const said = lines(blocks.filter((block) => block.kind !== "blockquote"));
    if (said) {
        return said;
    }
    return lines(blocks) || [...new Set(reading.hosts)].join(", ");
}

/** How a message is being read out: where bare addresses' sites are collected, and what breaks and embeds become. */
interface Reading {
    hosts: string[];
    lineBreak: string;
    embed: (containerId: string) => string;
}

function oneLine(parts: string[]): string {
    return parts.join(" ").replace(/\s+/gu, " ").trim();
}

function blockText(block: Block, reading: Reading): string {
    switch (block.kind) {
        case "paragraph":
        case "heading":
            return inlineText(block.children, reading);
        case "blockquote":
            return block.children.map((child) => blockText(child, reading)).join(reading.lineBreak);
        case "list":
            return block.items
                .map((item) => item.children.map((child) => blockText(child, reading)).join(" "))
                .join(reading.lineBreak);
        case "code":
            return block.value;
        case "embed":
            return reading.embed(block.ref.containerId);
        case "thematicBreak":
            return "";
    }
}

function inlineText(inlines: readonly Inline[], reading: Reading): string {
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
                text += inlineText(inline.children, reading);
                break;
            case "link": {
                const words = inlineText(inline.children, reading);
                const host = bareAddress(inline.href, words);
                if (host !== undefined) {
                    if (host) {
                        reading.hosts.push(host);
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
                text += reading.lineBreak;
                break;
            case "embed":
                text += reading.embed(inline.ref.containerId);
                break;
            // A timestamp is drawn in the reader's own zone, which the server that stores this has not got.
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
