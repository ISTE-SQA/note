/**
 * Quoting, in both directions — RocketChat's quote is our embed (§7.7, D13).
 *
 * RocketChat has no quote *object*. A quote is a **link to a message** at the front of the reply, with
 * a single space for its label so that no link text shows; the server recognises it on the way in and
 * hangs a `message_link` attachment off the message, and every client draws that as the little card
 * above the reply. Two things about that recognition, both measured against a 7.x server rather than
 * read anywhere:
 *
 * - **the address must be the server's own `Site_Url`, exactly.** The same link written against
 *   `127.0.0.1` where the setting said `localhost` posted as a plain link and no quote at all;
 * - **the path does not matter.** `/channel/wrongname?msg=…`, `/direct/nonsense?msg=…` and even
 *   `/?msg=…` were all expanded into the same quote. Only the host and the `msg` parameter are read.
 *
 * That is exactly what an embed of a message container is here, which is the whole point: a quote
 * coming in becomes an embed of the message it quotes — the real container, with its own backlink,
 * which opens and can be dragged like anything else — and an embedded message going out becomes the
 * link RocketChat expects. Nothing is invented in the middle: this is one fact written two ways.
 *
 * Everything in this file is pure, so both halves can be tested without a server or a browser.
 */

/** `!embed[<uuid>]{…}` as the platform's dialect writes it. The id shape is a v7 UUID. */
const EMBED = /!embed\[([0-9a-fA-F-]{36})\](\{[^}]*\})?/g;

/**
 * A link to one message, as RocketChat writes it.
 *
 * The path is `/channel/<name>` when we know one, purely so that the raw text is readable by a human
 * who ends up looking at it — the server ignores everything but the host and `msg`. The label is a
 * single space because that is what makes clients treat it as a quote rather than draw a link.
 */
export function quoteLink(siteUrl: string, messageId: string, path = ""): string {
    const base = siteUrl.replace(/\/+$/, "");
    return `[ ](${base}/${path.replace(/^\/+/, "")}?msg=${encodeURIComponent(messageId)})`;
}

/**
 * A **forward**: the message, quoted on a line of its own, and whatever was written to go with it.
 *
 * RocketChat has no forward object either — its own "Forward message" dialog posts exactly this into
 * each room it was asked to, and the server hangs the quoted message off it as a `message_link`
 * attachment, which every client draws as the card. So a forward from here is indistinguishable from
 * one made in RocketChat, and coming back in it is drawn the way any quote is (`embedQuotes`).
 *
 * `comment` is already in RocketChat's dialect (`outbound.ts`). An empty one sends the quote alone.
 */
export function forwardText(siteUrl: string, messageId: string, comment = ""): string {
    const words = comment.trim();
    return words ? `${quoteLink(siteUrl, messageId)}\n${words}` : quoteLink(siteUrl, messageId);
}

/** Every message id quoted by `text`, in the order they appear. */
export function quotedIds(text: string): string[] {
    const found: string[] = [];
    for (const match of text.matchAll(/\[\s*]\((\S+?)\)/g)) {
        const id = messageIdOf(match[1]!);
        if (id) {
            found.push(id);
        }
    }
    return found;
}

/** The `msg` parameter of a link, when it has one. Anything else is somebody's ordinary link. */
function messageIdOf(href: string): string | undefined {
    const query = href.indexOf("?");
    if (query < 0) {
        return undefined;
    }
    const found = new URLSearchParams(href.slice(query + 1)).get("msg");
    return found ?? undefined;
}

/**
 * **Inbound**: the quote links in a mirrored message, turned into embeds of the messages they quote.
 *
 * `resolve` answers with the container a message id was mirrored into, or nothing — and nothing is
 * the ordinary case for a quote of a message in another room, or of one further back than this room's
 * history goes. Those are left exactly as they arrived: a link, which is what they are. A later pass
 * that mirrors the quoted message does not go back and rewrite them, and that is a deliberate limit
 * rather than an oversight — the alternative is re-reading every message in the room on every pass.
 */
export function embedQuotes(
    text: string,
    resolve: (messageId: string) => string | undefined,
    unresolved?: (messageId: string) => string | undefined
): string {
    return text.replace(/\[\s*]\((\S+?)\)/g, (whole, href: string) => {
        const messageId = messageIdOf(href);
        const containerId = messageId ? resolve(messageId) : undefined;
        if (containerId) {
            return `!embed[${containerId}]{mode=embed}`;
        }
        return (messageId && unresolved?.(messageId)) || whole;
    });
}

/**
 * A quoted message this mirror does not hold, written out as a block quote of what the server said it
 * said — which is what a **forward** is drawn as, since its original is in another room.
 *
 * Its own paragraph, so whatever was written after the link stays a paragraph of its own. `text` is
 * already in this platform's dialect; `files` are the names of anything it carried that is not
 * attached to the message itself.
 */
export function quoteBlock(quote: { author: string; text: string; files: string[] }): string {
    const lines = [
        ...(quote.author ? [`**${quote.author}**`] : []),
        ...(quote.text.trim() ? quote.text.trim().split("\n") : []),
        ...quote.files.map((name) => `📎 ${name}`)
    ];
    if (lines.length === 0) {
        return "";
    }
    return `\n\n${lines.map((line) => (line.trim() ? `> ${line}` : ">")).join("\n")}\n\n`;
}

/**
 * **Outbound**: the message embeds in something being sent, turned back into quote links.
 *
 * `link` answers with the message id for a container, or nothing when the embed is of something else
 * — a table, a diagram, a page — which is left alone for the picture renderer to deal with (D13).
 * That split is the reason this takes a lookup rather than a map of everything: the composer knows
 * only what it holds, and asking about each embed is one request it was going to make anyway.
 *
 * A quote sits on its own line. RocketChat puts the link at the very front of the reply and every
 * client draws the card above the text; keeping the rest of the message where it was means a reply
 * written under a quote still reads as one.
 */
export function unembedQuotes(text: string, link: (containerId: string) => string | undefined): string {
    return text.replace(EMBED, (whole, containerId: string) => link(containerId) ?? whole);
}

/** Whether this text has an embed in it at all — the cheap check before asking about containers. */
export function embeddedIds(text: string): string[] {
    return [...text.matchAll(EMBED)].map((match) => match[1]!);
}
