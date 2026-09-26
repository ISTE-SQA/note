import type { Container } from "@note/protocol";
import { readMessage, type MessageInfo } from "./config";

/**
 * The `Message-ID`s in a header value, however the client that wrote it chose to separate them.
 *
 * RFC 5322 separates a list of message ids by nothing but optional whitespace, and `mailparser`
 * splits on exactly that. Real clients write commas — Exchange and several webmails do — and one of
 * them sent a conversation here whose `References` read `<a@x>,<b@y>,<c@z>` with no space anywhere
 * in it. With nothing to split on, the whole header parsed as **one** id; since the first entry of
 * `References` is what a conversation is keyed by, that mail opened a conversation of its own under
 * a key no other mail could ever produce, and the exchange split in two.
 *
 * Everything between angle brackets, then, ignoring whatever is between them. The bracketed form is
 * what the grammar requires and what every client writes; a value with no brackets at all falls back
 * to splitting on the separators, so a non-conformant sender is placed rather than dropped.
 *
 * It also reads a **stored** key, which is what makes the mail already filed under a mangled one
 * repairable: `mirror.ts` takes the first id out of it and files the mail where it always belonged.
 */
export function messageIdsIn(value: string | undefined | null): string[] {
    if (!value) {
        return [];
    }
    const bracketed = value.match(/<[^<>\s]+>/g);
    if (bracketed) {
        return bracketed;
    }
    return value
        .split(/[\s,;]+/)
        .map((entry) => entry.trim())
        .filter((entry) => entry.includes("@"));
}

/**
 * The row a conversation draws, stored on the conversation (ADR 0027).
 *
 * A thread's row used to be summarised by listing its messages, which was affordable while most rows
 * were lone mails whose whole row was in their own `config`. Now that every mail is a conversation
 * (ADR 0027) that is one listing per mail to draw a folder — a hundred and one requests for a
 * hundred mails, which is exactly the cost the mirror stores `preview` and `seen` on a message to
 * avoid. So the same trick, one level up.
 *
 * **Derived state, and it says so.** Everything here can be recomputed from the messages in the
 * thread, and {@link summarise} is what recomputes it. A thread mirrored before this carries none,
 * and a reader that finds none counts for itself rather than drawing a blank row — which is also
 * what makes this safe to be wrong: the worst a stale summary does is show yesterday's sender on a
 * row until the next message lands.
 */
export interface ThreadSummary {
    /** How many messages the conversation holds. The count badge appears when it is more than one. */
    count: number;
    /** Whether any of them is unread — which is what makes the row bold. */
    unread: boolean;
    /** How many unsent replies are waiting in it, for the row's **Draft** mark. */
    drafts: number;
    /**
     * The most recent message, which is the line the row actually shows: who it is from, when, and
     * its opening words. Absent for a conversation with no messages in it at all, which is a thread
     * holding nothing but a draft somebody has started.
     */
    latest?: {
        id: string;
        from: string;
        fromName: string;
        /**
         * Who that message was addressed to, which is the half of the row a folder of *our own* mail
         * shows: `Sent` and `Drafts` name the other party, and the sender there is always this
         * account (`otherThan`).
         *
         * Empty on a conversation summarised before this was here, which is a row that says nothing
         * in that column until the next message or the daily reconcile rewrites the summary. That is
         * the same tolerance every other field here has, and the alternative — listing the
         * conversation to find one address — is the request per row this whole type exists to avoid.
         */
        to: string[];
        date: string;
        preview: string;
    };
    /**
     * The date of the **oldest** message in the conversation, which is when the conversation started.
     *
     * Only the date: nothing draws the first message's sender or its opening words, and a second copy
     * of an entry nobody reads is bytes in every folder listing. It is here rather than derived when
     * needed because the incremental path ({@link withMessage}) never sees the other messages, and
     * because it is what the thread container's `sourceCreatedAt` is written from (ADR 0184).
     *
     * Absent on a conversation summarised before this existed, and on one holding only a draft.
     */
    first?: string;
}

function configOf(container: Container): Record<string, unknown> {
    return (container.config as Record<string, unknown> | null) ?? {};
}

/**
 * Which reading of "every mail in this conversation is a row of the folder it arrived in" a
 * conversation carries, as `config.filed`.
 *
 * A folder lists **mail**, one row each: `Sent` is what was sent, not the conversations somebody
 * took part in. A conversation lives in the folder its first mail landed in, and it used to stand
 * for every mail of its own that arrived there — so the second mail you sent in a thread you had
 * started had no row in `Sent` at all, and the one row there drew whatever the thread said last,
 * which was the other person's answer. Now every mail gets a link in the folder it arrived in,
 * wherever its conversation lives, and a conversation that says it is filed is not a row of its own:
 * its links are.
 *
 * A version on the conversation rather than a question the list asks, because the list is paged and
 * a thread and the links into it can be on different pages. A conversation that does not carry it
 * was mirrored before and draws as it always did until `mendAccount` has linked its mail.
 */
export const FILED_VERSION = 1;

/** Whether a conversation's mail is all linked from its folders, so the conversation is not a row itself. */
export function isFiled(container: Container): boolean {
    const filed = configOf(container).filed;
    return typeof filed === "number" && filed >= FILED_VERSION;
}

/**
 * What a thread says about itself, or nothing.
 *
 * Nothing rather than a default, because the two states a caller has to tell apart are "this
 * conversation is empty" and "nobody has written a summary for it yet". A default of zero would draw
 * the first for the second, and every conversation mirrored before ADR 0027 would list as blank.
 */
export function readSummary(container: Container): ThreadSummary | undefined {
    const raw = configOf(container).summary;
    if (!raw || typeof raw !== "object") {
        return undefined;
    }
    const record = raw as Record<string, unknown>;
    if (typeof record.count !== "number") {
        return undefined;
    }
    const latest = record.latest as Record<string, unknown> | undefined;
    return {
        count: record.count,
        unread: record.unread === true,
        drafts: typeof record.drafts === "number" ? record.drafts : 0,
        ...(typeof record.first === "string" ? { first: record.first } : {}),
        latest:
            latest && typeof latest.id === "string"
                ? {
                      id: latest.id,
                      from: typeof latest.from === "string" ? latest.from : "",
                      fromName: typeof latest.fromName === "string" ? latest.fromName : "",
                      to: Array.isArray(latest.to)
                          ? latest.to.filter((entry): entry is string => typeof entry === "string")
                          : [],
                      date: typeof latest.date === "string" ? latest.date : "",
                      preview: typeof latest.preview === "string" ? latest.preview : ""
                  }
                : undefined
    };
}

/** One message, as the summary keeps it. */
function entryOf(container: Container, info: MessageInfo): NonNullable<ThreadSummary["latest"]> {
    return {
        id: container.id,
        from: info.from,
        fromName: info.fromName,
        to: info.to,
        date: info.date,
        preview: info.preview
    };
}

/**
 * The summary of a conversation, counted from everything in it.
 *
 * The authority the incremental path is checked against, and what runs whenever a count can have gone
 * *down* — a flag read back from the server, a draft thrown away — which is the one thing adding a
 * message cannot tell you.
 *
 * "Most recent" is by the message's own `Date`, not by the order they were mirrored: a history import
 * walks a mailbox backwards, so the last message to arrive here is routinely the oldest one there.
 */
export function summarise(children: Container[]): ThreadSummary {
    const messages = children.filter((child) => child.type === "mail-message");
    let latest: NonNullable<ThreadSummary["latest"]> | undefined;
    let latestAt = Number.NEGATIVE_INFINITY;
    let first: string | undefined;
    let firstAt = Number.POSITIVE_INFINITY;
    let unread = false;
    for (const container of messages) {
        const info = readMessage(container);
        unread ||= !info.seen;
        const at = Date.parse(info.date);
        if (!latest || (Number.isFinite(at) && at >= latestAt)) {
            latest = entryOf(container, info);
            latestAt = Number.isFinite(at) ? at : latestAt;
        }
        if (Number.isFinite(at) && at < firstAt) {
            first = info.date;
            firstAt = at;
        }
    }
    return {
        count: messages.length,
        unread,
        drafts: children.filter((child) => child.type === "mail-draft").length,
        latest,
        ...(first ? { first } : {})
    };
}

/**
 * The summary after one more message, without listing the conversation again.
 *
 * The mirror stores mail one message at a time and holds the container it has just written, so the
 * common case — a mail arriving in a conversation — costs no request at all. Only the two answers
 * that can move backwards are recomputed the expensive way.
 */
export function withMessage(previous: ThreadSummary | undefined, container: Container): ThreadSummary {
    const info = readMessage(container);
    const base = previous ?? { count: 0, unread: false, drafts: 0 };
    const at = Date.parse(info.date);
    const previousAt = base.latest ? Date.parse(base.latest.date) : Number.NEGATIVE_INFINITY;
    const newer = !base.latest || !Number.isFinite(previousAt) || (Number.isFinite(at) && at >= previousAt);
    // The oldest is the mirror image of the newest, and it moves for the same reason: a mailbox is
    // imported backwards, so the message that has just arrived here is frequently the first one there.
    const firstAt = base.first ? Date.parse(base.first) : Number.POSITIVE_INFINITY;
    const older = Number.isFinite(at) && !(at >= firstAt);
    return {
        count: base.count + 1,
        unread: base.unread || !info.seen,
        drafts: base.drafts,
        latest: newer ? entryOf(container, info) : base.latest,
        ...(older ? { first: info.date } : base.first ? { first: base.first } : {})
    };
}

/** The summary as it goes into `config`, merged over whatever else the thread carries. */
export function withSummary(container: Container, summary: ThreadSummary): Record<string, unknown> {
    return { ...configOf(container), summary };
}

/**
 * A conversation's own dates, out of the same summary (ADR 0184): when it started, and when the last
 * thing in it was sent.
 *
 * Written beside `config` on every path that writes a summary, because they are the same fact and
 * the alternative is a thread whose row says "yesterday" and whose container says today. A summary
 * that predates {@link ThreadSummary.first} carries no start, and says so by leaving it out rather
 * than guessing at the latest message's date.
 */
export function threadDates(summary: ThreadSummary): { sourceCreatedAt?: string; sourceUpdatedAt?: string } {
    return {
        ...(summary.first ? { sourceCreatedAt: summary.first } : {}),
        ...(summary.latest?.date ? { sourceUpdatedAt: summary.latest.date } : {})
    };
}
