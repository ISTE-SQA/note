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

export function text(container: Container, key: string, fallback = ""): string {
    const value = config(container)[key];
    return typeof value === "string" ? value : fallback;
}

function list(container: Container, key: string): string[] {
    const value = config(container)[key];
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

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

/** Who a message is from, as one line: the name when there is one, the address when there is not. */
export function senderLabel(info: MessageInfo): string {
    return info.fromName || info.from || "(unknown sender)";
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
