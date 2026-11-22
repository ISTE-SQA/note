import { readRoom, speakerName, type MessageInfo, type RoomInfo } from "./config";
import type { Container } from "@note/protocol";

/**
 * What the side panel lists: every thread in this room, and every discussion hanging off it.
 *
 * The two are one panel because they are one question — *what else is going on in here that is not
 * the main line of the transcript* — and RocketChat itself keeps them in two, which is why nobody
 * ever finds the second one. They stay two **sections**, because the difference matters when you
 * click: a thread opens beside the transcript, a discussion is a room of its own.
 *
 * Pure, and separate from the view, for the reason `rooms.ts` gives: "which of these is a thread and
 * where does it sort" is easy to get wrong and impossible to see wrong in a screenshot.
 */

export interface ThreadRow {
    container: Container;
    info: MessageInfo;
    /** The message that started it, as one line. Empty until the transcript has read its text. */
    preview: string;
    /** Who started it, as a chat labels a message. */
    by: string;
    /**
     * When it was last answered, falling back to when it was started.
     *
     * This is what the list sorts by, and it is the only ordering a threads panel can have: a thread
     * opened in March and answered this morning is the live one, and putting it under a thread from
     * last week that nobody has touched is the version of this list nobody scrolls.
     */
    lastAt: string;
    replyCount: number;
}

export interface DiscussionRow {
    container: Container;
    info: RoomInfo;
}

/** The first line of a message, for a row that has one line to spend. */
export function oneLine(markdown: string): string {
    for (const raw of markdown.split("\n")) {
        const line = raw
            // A quote is a link with a blank label (`quote.ts`), so a reply to a quote would otherwise
            // preview as nothing at all.
            .replace(/\[\s*\]\([^)]*\)/g, "")
            .replace(/!embed\[[^\]]*\]/g, "")
            .replace(/[*_`>#]/g, "")
            .trim();
        if (line) {
            return line;
        }
    }
    return "";
}

/**
 * The threads in a room, newest activity first.
 *
 * Read from what is **mirrored**, exactly as the transcript is: a thread is a message with replies
 * hanging off it, and both halves are ordinary mirrored messages. So this covers the history that has
 * been fetched and no more — the same window the conversation itself draws from, which is the honest
 * answer here and the reason the panel says so when a room has never been read to its start.
 *
 * `replyCount` is the server's count and is used for the label; `lastAt` is computed from the replies
 * we actually hold, because a count arriving without its replies is normal (the mirror stores the
 * count on the parent as soon as it hears about it) and a thread that sorted by a reply nobody has
 * would jump to the top of the list and then open empty.
 */
export function threadsIn(
    messages: readonly { container: Container; info: MessageInfo }[],
    bodies: ReadonlyMap<string, string>
): ThreadRow[] {
    const latest = new Map<string, string>();
    for (const entry of messages) {
        if (!entry.info.threadId) {
            continue;
        }
        const seen = latest.get(entry.info.threadId) ?? "";
        if (entry.info.at > seen) {
            latest.set(entry.info.threadId, entry.info.at);
        }
    }

    return messages
        .filter((entry) => !entry.info.threadId && entry.info.replyCount > 0)
        .map((entry) => ({
            container: entry.container,
            info: entry.info,
            preview: oneLine(bodies.get(entry.container.id) ?? entry.container.title),
            by: speakerName(entry.info),
            lastAt: latest.get(entry.info.messageId) ?? entry.info.at,
            replyCount: entry.info.replyCount
        }))
        .sort((left, right) => Date.parse(right.lastAt) - Date.parse(left.lastAt));
}

/**
 * The discussions hanging off one room, from the rooms the rail already has.
 *
 * By the **upstream** id and not the container's, because that is what RocketChat's `prid` names and
 * what the mirror copies onto the container (`config.parentRoomId`). A room with no `channelId` — one
 * mirrored before that field existed — matches nothing rather than everything, which is the way round
 * that fails quietly.
 */
export function discussionsOf(rooms: readonly Container[], channelId: string): DiscussionRow[] {
    if (!channelId) {
        return [];
    }
    return rooms
        .map((container) => ({ container, info: readRoom(container) }))
        .filter((row) => row.info.parentRoomId === channelId)
        .sort((left, right) =>
            left.container.title.localeCompare(right.container.title, undefined, { sensitivity: "base" })
        );
}

/** Whether a row survives what has been typed into the panel's search box. */
export function matchesThread(row: ThreadRow, needle: string): boolean {
    if (!needle) {
        return true;
    }
    const term = needle.toLowerCase();
    return (
        row.preview.toLowerCase().includes(term) ||
        row.by.toLowerCase().includes(term) ||
        row.info.username.toLowerCase().includes(term) ||
        row.container.title.toLowerCase().includes(term)
    );
}

/** Whether a discussion's title or topic contains the filter, case-insensitively; everything matches none. */
export function matchesDiscussion(row: DiscussionRow, needle: string): boolean {
    if (!needle) {
        return true;
    }
    const term = needle.toLowerCase();
    return row.container.title.toLowerCase().includes(term) || row.info.topic.toLowerCase().includes(term);
}
