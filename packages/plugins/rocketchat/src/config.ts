import type { Container } from "@note/protocol";

/** What the mirror writes on each container, read back in the browser. Missing is never an error. */

export interface Reaction {
    /** RocketChat's shortcode, colons included: `:thumbsup:`. */
    emoji: string;
    usernames: string[];
}

export interface MessageInfo {
    messageId: string;
    at: string;
    authorId: string;
    authorName: string;
    username: string;
    hasFile: boolean;
    /** Set when this message is a reply inside a thread, naming the message it answers. */
    threadId: string;
    /** How many replies hang off this one. Zero for everything that is not a thread's first message. */
    replyCount: number;
    reactions: Reaction[];
    editedAt: string;
}

export interface RoomInfo {
    channelId: string;
    /** `c` public, `p` private, `d` direct. */
    kind: string;
    /** Which section of the sidebar it belongs to. */
    group: string;
    topic: string;
    unread: number;
    parentRoomId: string;
}

function config(container: Container): Record<string, unknown> {
    return (container.config as Record<string, unknown> | null) ?? {};
}

function text(raw: Record<string, unknown>, key: string): string {
    return typeof raw[key] === "string" ? raw[key] : "";
}

function count(raw: Record<string, unknown>, key: string): number {
    return typeof raw[key] === "number" ? raw[key] : 0;
}

export function readMessage(container: Container): MessageInfo {
    const raw = config(container);
    const reactions = Array.isArray(raw.reactions) ? (raw.reactions as Reaction[]) : [];
    return {
        messageId: text(raw, "messageId"),
        at: text(raw, "at"),
        authorId: text(raw, "authorId"),
        authorName: text(raw, "authorName"),
        username: text(raw, "username"),
        hasFile: raw.hasFile === true,
        threadId: text(raw, "threadId"),
        replyCount: count(raw, "replyCount"),
        reactions: reactions.filter((reaction) => typeof reaction?.emoji === "string"),
        editedAt: text(raw, "editedAt")
    };
}

export function readRoom(container: Container): RoomInfo {
    const raw = config(container);
    return {
        channelId: text(raw, "channelId"),
        kind: text(raw, "kind") || "c",
        group: text(raw, "group"),
        topic: text(raw, "topic"),
        unread: count(raw, "unread"),
        parentRoomId: text(raw, "parentRoomId")
    };
}

/** `username → blobId` for the faces the mirror has fetched. Reached through the server container. */
export function readAvatars(server: Container | undefined): Record<string, string> {
    if (!server) {
        return {};
    }
    const raw = config(server).avatars;
    return raw && typeof raw === "object" ? (raw as Record<string, string>) : {};
}

/** Who said it, as a chat labels a message: the display name, falling back to the handle. */
export function speakerName(info: MessageInfo): string {
    return info.authorName || info.username || "someone";
}

/** The clock, which is what a chat puts beside every message. The day is a divider, not a suffix. */
export function timeLabel(iso: string): string {
    const date = new Date(iso);
    if (!iso || Number.isNaN(date.getTime())) {
        return "";
    }
    return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** The full stamp, for the `title` of a message: the reader asking "which Tuesday?" gets an answer. */
export function fullLabel(iso: string): string {
    const date = new Date(iso);
    return !iso || Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

/**
 * The divider between one day and the next: "Today", "Yesterday", or the date.
 *
 * Every chat client has this, and it is not decoration — without it a conversation that paused for a
 * week reads as one continuous exchange, and the times beside the messages actively mislead.
 */
export function dayLabel(iso: string): string {
    const date = new Date(iso);
    if (!iso || Number.isNaN(date.getTime())) {
        return "";
    }
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    if (date.toDateString() === today.toDateString()) {
        return "Today";
    }
    if (date.toDateString() === yesterday.toDateString()) {
        return "Yesterday";
    }
    return date.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
}

/** Whether two messages fall on the same day, and therefore need no divider between them. */
export function sameDay(left: string, right: string): boolean {
    const a = new Date(left);
    const b = new Date(right);
    return !Number.isNaN(a.getTime()) && !Number.isNaN(b.getTime()) && a.toDateString() === b.toDateString();
}

/** Whether two consecutive messages should be shown as one run: same person, within five minutes. */
export function continues(previous: MessageInfo | undefined, current: MessageInfo): boolean {
    if (!previous || previous.authorId !== current.authorId) {
        return false;
    }
    if (!sameDay(previous.at, current.at)) {
        return false;
    }
    const gap = Date.parse(current.at) - Date.parse(previous.at);
    return Number.isFinite(gap) && gap >= 0 && gap < 5 * 60_000;
}

/**
 * The characters behind RocketChat's shortcodes, for the ones people actually press.
 *
 * Deliberately a short list and not an emoji library: a reaction bar is a dozen glyphs, a full set is
 * a megabyte, and the fallback — showing `:shipit:` as written — is honest rather than broken. Names
 * are RocketChat's, which are GitHub's.
 */
const EMOJI: Record<string, string> = {
    ":+1:": "👍",
    ":thumbsup:": "👍",
    ":-1:": "👎",
    ":thumbsdown:": "👎",
    ":smile:": "😄",
    ":grinning:": "😀",
    ":joy:": "😂",
    ":slight_smile:": "🙂",
    ":wink:": "😉",
    ":thinking:": "🤔",
    ":heart:": "❤️",
    ":fire:": "🔥",
    ":tada:": "🎉",
    ":rocket:": "🚀",
    ":eyes:": "👀",
    ":clap:": "👏",
    ":pray:": "🙏",
    ":ok_hand:": "👌",
    ":white_check_mark:": "✅",
    ":heavy_check_mark:": "✔️",
    ":x:": "❌",
    ":warning:": "⚠️",
    ":bug:": "🐛",
    ":sob:": "😭",
    ":100:": "💯",
    ":coffee:": "☕",
    ":wave:": "👋"
};

export function emojiFor(shortcode: string): string {
    return EMOJI[shortcode] ?? shortcode;
}
