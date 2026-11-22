import type { Container } from "@note/protocol";

/**
 * What the mail plugin keeps in each container's `config`, read from the browser side.
 *
 * All of it is written by the service while mirroring, and all of it is *derived* from the mailbox —
 * so nothing here is authoritative, and a value that fails to parse is treated as missing rather than
 * as an error. A message list that refuses to draw because one mail had no `Date` header would be a
 * mail client that refuses to open, and mail is full of headers nobody validated.
 */

export interface MessageInfo {
    uid: number;
    messageId: string;
    /**
     * The conversation this message belongs to, as the mirror keyed it — which is the `Message-ID` of
     * whatever started the conversation.
     *
     * Read here because a reply has to *say* it: `References` is what threads a mail at the far end,
     * and what this plugin's own mirror threads on when the copy comes back from `Sent` (ADR 0027).
     */
    threadKey: string;
    from: string;
    fromName: string;
    to: string[];
    cc: string[];
    date: string;
    seen: boolean;
    hasAttachments: boolean;
    /**
     * The opening words of the body, written by the mirror. Empty for anything mirrored before
     * previews existed — the list treats that as "not known yet" and reads the body once, rather than
     * showing a blank line where the content should be.
     */
    preview: string;
}

function config(container: Container): Record<string, unknown> {
    return (container.config as Record<string, unknown> | null) ?? {};
}

/** A string from a container's config, or the fallback when it is missing or not a string. */
export function text(container: Container, key: string, fallback = ""): string {
    const value = config(container)[key];
    return typeof value === "string" ? value : fallback;
}

function list(container: Container, key: string): string[] {
    const value = config(container)[key];
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** A mirrored mail's config, read defensively into what the reader and the list draw. */
export function readMessage(container: Container): MessageInfo {
    const raw = config(container);
    return {
        uid: typeof raw.uid === "number" ? raw.uid : 0,
        messageId: text(container, "messageId"),
        threadKey: text(container, "threadKey"),
        from: text(container, "from"),
        fromName: text(container, "fromName"),
        to: list(container, "to"),
        cc: list(container, "cc"),
        date: text(container, "date"),
        seen: raw.seen === true,
        hasAttachments: raw.hasAttachments === true,
        preview: text(container, "preview")
    };
}

/** A mail of a conversation as the thread views draw it: the container, its config read, and whether it is open. */
export interface MessageEntry {
    container: Container;
    info: MessageInfo;
    open: boolean;
}

/** The mails among a conversation's children, read and closed, oldest first. */
export function messageEntries(children: readonly Container[]): MessageEntry[] {
    const rows = children
        .filter((child) => child.type === "mail-message")
        .map((container) => ({ container, info: readMessage(container), open: false }));
    rows.sort((left, right) => Date.parse(left.info.date) - Date.parse(right.info.date));
    return rows;
}

/**
 * Whether a file of `message` is a picture **in** its body rather than something attached to it: an
 * image the HTML shows by `cid:` — a signature's logo, a newsletter's banner.
 *
 * Read from the part rather than from the HTML, because the HTML the mirror stores has those pictures
 * written in as `data:` URIs (`simpleParser`), so there is no `cid:` left in it to look for. A mail
 * with no HTML has nowhere to show one, so its parts are attachments whatever they are marked.
 */
export function isInlinePicture(file: Container, message: Container): boolean {
    return (
        Boolean(text(file, "cid")) &&
        text(file, "contentType").startsWith("image/") &&
        Boolean(text(message, "htmlBlobId"))
    );
}

/** Who a message is from, as one line: the name when there is one, the address when there is not. */
export function senderLabel(info: MessageInfo): string {
    return info.fromName || info.from || "(unknown sender)";
}

/**
 * The addresses on a mail that are not this account's own, in the order they were given.
 *
 * What a folder of mail *we* sent has to name. "Who it is from" is the useless answer in `Sent` and
 * `Drafts` — it is always this account — so those two name the other party instead, and the other
 * party is whatever is left once our own address is struck out.
 *
 * It takes a list rather than a `MessageInfo` because the recipients are not always where the answer
 * is. A conversation that started here collects the replies to it as well (ADR 0027), so the newest
 * message in one is routinely **inbound**: its `to` is us, and the person the row is about is its
 * sender. Handing the recipients in first and the sender behind them makes both directions come out
 * the same way round.
 *
 * Folded and de-duplicated by address, because a mail that copies somebody twice is a mail and
 * `Anna@x.de` is the same person as `anna@x.de`.
 */
export function otherThan(addresses: string[], own: string): string[] {
    const mine = own.trim().toLowerCase();
    const seen = new Set<string>();
    const others: string[] = [];
    for (const address of addresses) {
        const key = address.trim().toLowerCase();
        if (!key || key === mine || seen.has(key)) {
            continue;
        }
        seen.add(key);
        others.push(address.trim());
    }
    return others;
}

/** What a folder listing has of the people on one of its rows, whichever of the four shapes it is. */
export interface RowParty {
    /** The sender as the row would say it: a display name if the mail carried one. */
    from: string;
    /** The sender's bare address, or nothing for a row with no message behind it — an unsent draft. */
    sender: string;
    /** Who the mail was addressed to, as bare addresses. */
    to: string[];
}

/**
 * The name in a folder listing's first column, for a folder that names the other party.
 *
 * Three answers in order of how much they are worth, and the fallbacks are not decoration. Striking
 * ourselves out leaves nothing in two real cases — a mail sent to oneself, and a conversation whose
 * stored summary predates recipients — and a column that is blank on some rows and filled on others
 * reads as a list that is broken rather than as one being honest about a field it has not got.
 */
export function partyLabel(party: RowParty, own: string): string {
    const others = otherThan([...party.to, party.sender], own);
    return others.length > 0 ? others.join(", ") : party.to.join(", ") || party.from;
}

/**
 * Who the circle beside that column is of — which has to be the same person the column names, or the
 * row reads as somebody else's mail.
 *
 * Nothing when there is nobody left to name, and then the caller keeps the sender's own circle: an
 * empty grey disc would make the row a different shape from the rest of the list.
 *
 * `fromName` is always empty because the mirror keeps no display name for a recipient — `To` is stored
 * as bare addresses, with no `toName` beside `fromName` — so the initial comes off the address, which
 * is what `initialsOf` already falls back to for a sender who sent no name.
 */
export function partyAvatar(party: RowParty, own: string): Pick<MessageInfo, "from" | "fromName"> | undefined {
    const [first] = otherThan([...party.to, party.sender], own);
    return first ? { from: first, fromName: "" } : undefined;
}

/**
 * A date as a person reads it: the time for today, the weekday for this week, the date beyond that.
 * A mail list that says "13 Aug 2026, 14:02" on every row makes the reader do the arithmetic.
 */
export function whenLabel(iso: string): string {
    if (!iso) {
        return "";
    }
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
        return "";
    }
    const now = new Date();
    const sameDay = date.toDateString() === now.toDateString();
    if (sameDay) {
        return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    }
    const days = (now.getTime() - date.getTime()) / 86_400_000;
    if (days < 7 && days >= 0) {
        return date.toLocaleDateString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
    }
    return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}
