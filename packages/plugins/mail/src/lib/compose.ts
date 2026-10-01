import { senderLabel, type MessageInfo } from "./config";

/**
 * What "reply", "reply all" and "forward" actually mean, as three pure functions.
 *
 * They are here rather than in the composer because each of them is a small pile of rules that is
 * easy to get subtly wrong and impossible to see wrong by looking: replying to all and including
 * yourself sends you your own mail; forwarding without quoting sends a stranger an empty page; a
 * subject that gains a second "Re:" every round is how mail threads end up called
 * "Re: Re: Re: Re: lunch".
 */

export type ComposeMode = "reply" | "replyAll" | "forward";

export interface Draft {
    to: string[];
    cc: string[];
    subject: string;
    /** Set for a reply, so the far end threads it. Never set for a forward: it starts a conversation. */
    inReplyTo?: string;
    references: string[];
}

/** Case-insensitively unique, order preserved, empties dropped. Addresses are not case-sensitive. */
function unique(addresses: string[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const address of addresses) {
        const key = address.trim().toLowerCase();
        if (key && !seen.has(key)) {
            seen.add(key);
            result.push(address.trim());
        }
    }
    return result;
}

function without(addresses: string[], mine: string): string[] {
    const key = mine.trim().toLowerCase();
    return key ? addresses.filter((address) => address.trim().toLowerCase() !== key) : addresses;
}

/**
 * A subject with exactly one prefix.
 *
 * Matched loosely on purpose: `RE:`, `Re :`, `AW:` (German), `SV:` (Scandinavian) and `Fwd:`/`FW:`
 * all mean the prefix is already there, and stacking another on top is what produces the subjects
 * everyone recognises and nobody wants.
 */
export function prefixed(subject: string, prefix: "Re" | "Fwd"): string {
    const existing = /^\s*(re|aw|sv|fwd?|wg)\s*:\s*/i;
    const bare = subject.replace(existing, "").trim();
    return `${prefix}: ${bare}`;
}

/**
 * Addresses in angle brackets, which in markdown is an **autolink**.
 *
 * Not decoration: a bare `alice@note.test` in the editor's markdown does not survive to the rendered
 * output — the quoted `To:` line came out empty while the `From:` line, which has always had angle
 * brackets, rendered fine. Whatever consumes the bare form (an autolinker, a mention), the bracketed
 * form is the one markdown defines for an address and the one that renders.
 */
function autolinked(addresses: string[]): string {
    return addresses.map((address) => `<${address}>`).join(", ");
}

/**
 * The header block over a quote, as markdown: a rule, then who it was from, to whom, when and about
 * what — the block Outlook writes, and the one both halves of a sent mail start their quote with.
 */
export function quoteHeader(info: MessageInfo, subject: string): string {
    const when = info.date ? new Date(info.date).toLocaleString() : "";
    // A sender with no name is labelled by their address, which is not worth saying twice.
    const name = senderLabel(info);
    const from = !info.from ? name : name === info.from ? `<${info.from}>` : `${name} <${info.from}>`;
    const header = [
        `**From:** ${from}`,
        info.to.length > 0 ? `**To:** ${autolinked(info.to)}` : "",
        info.cc.length > 0 ? `**Cc:** ${autolinked(info.cc)}` : "",
        when ? `**Date:** ${when}` : "",
        `**Subject:** ${subject}`
    ].filter(Boolean);
    return ["---", "", ...header].join("\n");
}

/**
 * The quoted original, as markdown.
 *
 * The header block and then the body behind `>`, which is what every mail client produces and what
 * `previewOf` knows to skip when it draws a list row.
 */
export function quote(info: MessageInfo, subject: string, body: string): string {
    const quoted = body
        .split("\n")
        .map((line) => (line.trim() ? `> ${line}` : ">"))
        .join("\n");

    return ["", quoteHeader(info, subject), "", quoted, ""].join("\n");
}

/**
 * The draft one of the three actions starts from.
 *
 * `mine` is the account's own address, and is removed from the recipients of a reply-all — otherwise
 * every reply-all puts a copy of the conversation back in your own inbox, which is both noise and, on
 * a mirror that then re-reads it, a thread that grows a message every time you answer it.
 */
export function draftFor(mode: ComposeMode, info: MessageInfo, options: { subject: string; mine: string }): Draft {
    if (mode === "forward") {
        return {
            to: [],
            cc: [],
            subject: prefixed(options.subject, "Fwd"),
            // Deliberately no `inReplyTo`: a forward is a new conversation with somebody who was not
            // in the old one, and threading it into theirs would be wrong at their end.
            references: []
        };
    }

    const to = without(unique([info.from]), options.mine);
    const cc = mode === "replyAll" ? without(unique([...info.to, ...info.cc]), options.mine) : [];
    return {
        to,
        // A reply-all with the sender also in `To` must not repeat them in `Cc`.
        cc: cc.filter((address) => !to.some((entry) => entry.toLowerCase() === address.toLowerCase())),
        subject: prefixed(options.subject, "Re"),
        inReplyTo: info.messageId || undefined,
        references: referencesFor(info)
    };
}

/**
 * The `References` of a reply: **the conversation's root first**, then the message being answered.
 *
 * It used to be the answered message alone, which is wrong in the one way that matters and was
 * invisible for as long as sent mail went nowhere. Every mail client — including this plugin's own
 * mirror — threads on the *first* entry of `References` (`mirror.ts`), so a reply to the third message
 * of a conversation, quoting only that message, announces itself as the start of a new conversation
 * about the same subject. At the far end that splits the thread; here it meant the copy filed in
 * `Sent` came back as a mail of its own instead of joining the exchange it answers (ADR 0027).
 *
 * The root is what the mirror stored as `threadKey`, which is exactly the `Message-ID` the
 * conversation is keyed by. Two entries rather than the whole chain: RFC 5322 asks for the parent's
 * references plus the parent, this plugin does not keep the chain, and root-plus-parent is what every
 * client actually needs to place the mail.
 */
function referencesFor(info: MessageInfo): string[] {
    return unique([info.threadKey, info.messageId].filter(Boolean));
}

/** Splits what somebody typed into a recipients field. Commas and semicolons both, because both. */
export function parseAddresses(input: string): string[] {
    return unique(input.split(/[,;]/).map((entry) => entry.trim()));
}
