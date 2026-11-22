import type { Container } from "@note/protocol";
import { readBlocks, type UiBlock } from "./uikit.js";
import { readPictures, type ChatPicture } from "./pictures.js";

/** What the mirror writes on each container, read back in the browser. Missing is never an error. */

export interface Reaction {
    /** RocketChat's shortcode, colons included: `:thumbsup:`. */
    emoji: string;
    usernames: string[];
}

/** Reacting from a phone's long-press sheet, which is also where a phone reads who reacted. */
export interface SheetReactions {
    /** The emoji this account has already left. */
    mine: string[];
    pick: (shortcode: string) => void;
    /** What is on the message now, with the names of who left each. */
    present: { emoji: string; mine: boolean; names: string[] }[];
}

export interface MessageInfo {
    messageId: string;
    at: string;
    authorId: string;
    authorName: string;
    username: string;
    hasFile: boolean;
    /**
     * Whether there are words to read. False only where the mirror said so — a picture posted on its
     * own — because a message whose text is not asked for is drawn without any. A row from before the
     * mirror said either reads as true.
     */
    hasText: boolean;
    /** Set when this message is a reply inside a thread, naming the message it answers. */
    threadId: string;
    /** How many replies hang off this one. Zero for everything that is not a thread's first message. */
    replyCount: number;
    reactions: Reaction[];
    editedAt: string;
    /**
     * Mirrored because somebody clicked it in an upstream search (ADR 0062), rather than because it
     * was in the window this room imported.
     *
     * Written by the mirror since that decision and read back only since ADR 0179, which is the point
     * at which it started to matter: such a message is written *now* however old it is, so it sits at
     * the end of the tree's order and the transcript has to leave it out rather than draw a message
     * from 2023 under today's.
     */
    viaSearch: boolean;
    /** What an app drew in the message, read through the whitelist again (ADR 0230). Empty for nearly all. */
    blocks: UiBlock[];
    /** For a message with blocks: its own text without what the blocks say. Empty when the app left none. */
    lead: string;
    /** Pictures it shows from a URL — a GIF, a linked picture (`pictures.ts`). Empty for nearly all. */
    pictures: ChatPicture[];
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
    /**
     * When the mirror last read this room — and, by its absence, that nobody ever has. Adding an
     * account mirrors rooms and not their contents, so an unsynced room is one to ask for a first
     * page of before drawing it.
     */
    lastSync: string;
    /** The mirror has the oldest message there is: scrolling up has nothing left to ask for. */
    reachedStart: boolean;
    /** When something was last said here, as ISO — what the rail sorts by. Empty when nobody knows. */
    lastAt: string;
    /**
     * The newest message in one line, and who said it — the second line of a room's row where there
     * is room for two (`service/source.ts`, `previewFor`).
     *
     * Empty for three different reasons the row cannot tell apart and does not need to: nothing has
     * been said here yet, the server keeps no last message (`Store_Last_Message` off), or the mirror
     * has not had a pass since this was added. In all three the row is one line, which is what it
     * always was.
     */
    lastText: string;
    lastBy: string;
    /** Who is in a direct message, by handle, this account included. Empty for every other room. */
    members: string[];
    /** The other person in a one-to-one direct message, as RocketChat names the room. Empty otherwise. */
    peer: string;
    /** How many people the room has. Zero when the mirror has not said. */
    memberCount: number;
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

/** A mirrored message's config, read defensively into what a conversation draws. */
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
        hasText: raw.hasText !== false,
        threadId: text(raw, "threadId"),
        replyCount: count(raw, "replyCount"),
        reactions: reactions.filter((reaction) => typeof reaction?.emoji === "string"),
        editedAt: text(raw, "editedAt"),
        viaSearch: raw.viaSearch === true,
        // Absent on every message nobody's app wrote, which is nearly all of them: nothing to read.
        blocks: raw.blocks === undefined ? [] : readBlocks(raw.blocks),
        pictures: raw.pictures === undefined ? [] : readPictures(raw.pictures),
        lead: text(raw, "lead")
    };
}

/** A mirrored room's config, read defensively into what the rail and the header draw. */
export function readRoom(container: Container): RoomInfo {
    const raw = config(container);
    return {
        channelId: text(raw, "channelId"),
        kind: text(raw, "kind") || "c",
        group: text(raw, "group"),
        topic: text(raw, "topic"),
        unread: count(raw, "unread"),
        parentRoomId: text(raw, "parentRoomId"),
        lastSync: text(raw, "lastSync"),
        reachedStart: raw.reachedStart === true,
        lastAt: text(raw, "lastAt"),
        lastText: text(raw, "lastText"),
        lastBy: text(raw, "lastBy"),
        members: Array.isArray(raw.members)
            ? raw.members.filter((member): member is string => typeof member === "string")
            : [],
        peer: text(raw, "peer"),
        memberCount: count(raw, "memberCount")
    };
}

/**
 * A date formatter for these options in the reader's locale, made once.
 *
 * `toLocaleTimeString(undefined, options)` builds a new `Intl.DateTimeFormat` on every call, and that
 * is most of what a call costs. A transcript asks for four labels per message, so opening a room of
 * fifty spent tens of milliseconds of the first paint making the same four formatters two hundred
 * times. The output is the same: these are the formatters those methods make.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatted(date: Date, options: Intl.DateTimeFormatOptions): string {
    const key = JSON.stringify(options);
    let formatter = formatters.get(key);
    if (!formatter) {
        formatter = new Intl.DateTimeFormat(undefined, options);
        formatters.set(key, formatter);
    }
    return formatter.format(date);
}

/** What `toLocaleString()` with no options shows: the date and the clock, with seconds. */
const EVERYTHING: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric"
};

/**
 * When a message was sent, in the room a quote or a search hit has for it: the clock for today, and
 * the date with the clock otherwise — never the seconds. The full stamp is its tooltip.
 */
export function stampLabel(iso: string): string {
    const date = new Date(iso);
    if (!iso || Number.isNaN(date.getTime())) {
        return "";
    }
    if (date.toDateString() === new Date().toDateString()) {
        return timeLabel(iso);
    }
    return formatted(date, {
        day: "numeric",
        month: "short",
        ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
        hour: "2-digit",
        minute: "2-digit"
    });
}

/** `username → blobId` for the faces the mirror has fetched. Reached through the server container. */
export function readAvatars(server: Container | undefined): Record<string, string> {
    if (!server) {
        return {};
    }
    const raw = config(server).avatars;
    return raw && typeof raw === "object" ? (raw as Record<string, string>) : {};
}

/**
 * The handle this account is signed in **as**, off the server container.
 *
 * `selfUsername` is what the mirror asked the server (`whoami`); `username` is what somebody typed
 * into the account dialog, and is the fallback for a server whose mirror has not run since it was
 * added. It is empty for every account signing in with a personal access token (ADR 0010), which is
 * why the mirrored answer had to exist at all.
 *
 * Read in three places — whose messages may be corrected, whose reactions show as pressed, and who
 * not to offer when picking people for a new room — so it is one function rather than three copies
 * of the same fallback.
 */
export function readSelf(server: Container | undefined): string {
    const raw = server ? config(server) : {};
    return text(raw, "selfUsername") || text(raw, "username");
}

/** This account's RocketChat user id, off the server container. Empty until a pass has mirrored it. */
export function readSelfId(server: Container | undefined): string {
    return server ? text(config(server), "selfUserId") : "";
}

/**
 * Whether this account wrote a message: by user id when both sides have one, by handle otherwise.
 *
 * The id first because it is the one that survives a rename. Matched by handle alone, an account
 * renamed since it was added — or one whose mirrored handle was stale — owned none of its messages,
 * and every Edit vanished with no word as to why (2026-10-09).
 */
export function isMine(info: MessageInfo, self: string, selfId = ""): boolean {
    if (selfId && info.authorId) {
        return info.authorId === selfId;
    }
    return self.length > 0 && info.username === self;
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
    return formatted(date, { hour: "2-digit", minute: "2-digit" });
}

/** The full stamp, for the `title` of a message: the reader asking "which Tuesday?" gets an answer. */
export function fullLabel(iso: string): string {
    const date = new Date(iso);
    return !iso || Number.isNaN(date.getTime()) ? "" : formatted(date, EVERYTHING);
}

/**
 * The divider between one day and the next: "Today", "Yesterday", or the date.
 *
 * Every chat client has this, and it is not decoration — without it a conversation that paused for a
 * week reads as one continuous exchange, and the times beside the messages actively mislead. A day
 * from an earlier year carries that year, for the same reason: "Tuesday, 3 June" in a room that has
 * been running since 2023 names four different Tuesdays.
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
    return formatted(date, {
        weekday: "long",
        day: "numeric",
        month: "long",
        ...(date.getFullYear() === today.getFullYear() ? {} : { year: "numeric" })
    });
}

/**
 * When something last happened, in the space a list row has for it.
 *
 * The clock for today and the day for anything else, which is the rule every list of conversations
 * uses: "14:32" answers "is this still going on" and "Tuesday" answers "how long ago", and neither
 * question is asked about the other's answer.
 */
/**
 * When something was last said, for a **list** of rooms rather than for one message.
 *
 * Deliberately not {@link whenLabel}, which answers "Monday, 3 March" — right above a thread, where
 * it is the only date on screen and is read once, and wrong in a column of twenty where it is the
 * widest thing in the row and pushes the name out. This is the ladder every phone's chat list uses:
 * the clock today, the word yesterday, the weekday inside a week, and a short date past that. Each
 * step is the least that still distinguishes it from the rows around it.
 */
export function listLabel(iso: string): string {
    const date = new Date(iso);
    if (!iso || Number.isNaN(date.getTime())) {
        return "";
    }
    const day = dayLabel(iso);
    if (day === "Today") {
        return timeLabel(iso);
    }
    if (day === "Yesterday") {
        return day;
    }
    // Six days rather than seven: at seven, "Tuesday" is ambiguous between this week and last.
    const days = (Date.now() - date.getTime()) / 86_400_000;
    if (days < 6) {
        return formatted(date, { weekday: "short" });
    }
    return formatted(date, {
        day: "numeric",
        month: "numeric",
        ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "2-digit" })
    });
}

/** A time for today, and the day's label for any other day. */
export function whenLabel(iso: string): string {
    const day = dayLabel(iso);
    return day === "Today" ? timeLabel(iso) : day;
}

/** Whether two messages fall on the same day, and therefore need no divider between them. */
export function sameDay(left: string, right: string): boolean {
    const a = new Date(left);
    const b = new Date(right);
    return !Number.isNaN(a.getTime()) && !Number.isNaN(b.getTime()) && a.toDateString() === b.toDateString();
}

/**
 * Whether two consecutive messages should be shown as one run: same person, within five minutes.
 *
 * The same person by id when both rows know it, and by handle when one does not. A row that was sent
 * from here and has not arrived yet knows only the handle: compared by id, the second of two quick
 * messages grew a name of its own — the first had arrived, the second had not — and lost it a moment
 * later, when it arrived too.
 *
 * A gap a little below zero is still a run, for the same row: it is timed by this machine's clock and
 * the message above it by the server's, and the two need not agree to the second.
 */
export function continues(previous: MessageInfo | undefined, current: MessageInfo): boolean {
    if (!previous || !sameAuthor(previous, current)) {
        return false;
    }
    if (!sameDay(previous.at, current.at)) {
        return false;
    }
    const gap = Date.parse(current.at) - Date.parse(previous.at);
    return Number.isFinite(gap) && gap > -CLOCK_SKEW && gap < 5 * 60_000;
}

/** How far this machine's clock may disagree with the server's before a row stops continuing a run. */
const CLOCK_SKEW = 60_000;

function sameAuthor(left: MessageInfo, right: MessageInfo): boolean {
    if (left.authorId && right.authorId) {
        return left.authorId === right.authorId;
    }
    return left.username !== "" && left.username === right.username;
}

/**
 * What this server says about editing what has already been sent: whether at all, and for how long.
 *
 * Mirrored onto the server container because the browser cannot ask — the setting lives on somebody
 * else's host and plugin code is held to `connect-src 'self'` (D4). Absent, it is "allowed, no limit":
 * the permissive answer, because the alternative is hiding a gesture that would have worked, and the
 * server refuses for itself either way.
 */
export interface EditPolicy {
    allowed: boolean;
    /** Minutes after which the server stops accepting an edit. Zero is no limit — RocketChat's own convention. */
    minutes: number;
}

/**
 * What the server allows for editing a message — whether at all, and for how many minutes (0: no
 * limit). Allowed, without a limit, when the server has said nothing.
 */
export function readEditPolicy(server: Container | undefined): EditPolicy {
    const raw = server ? config(server).editing : undefined;
    if (!raw || typeof raw !== "object") {
        return { allowed: true, minutes: 0 };
    }
    const value = raw as { allowed?: unknown; minutes?: unknown };
    return {
        allowed: value.allowed !== false,
        minutes: typeof value.minutes === "number" && value.minutes > 0 ? value.minutes : 0
    };
}

/**
 * What this server will take as an attachment — the two halves of RocketChat's own upload policy,
 * mirrored onto the server container because the browser cannot ask (D4).
 *
 * **The empties mean opposite things**, which is RocketChat's convention and not a quirk worth
 * smoothing over: an empty *whitelist* means every type is allowed, an empty *blacklist* means none
 * is refused. So `allow` falls back to the intent this composer has anyway — pictures, which a room
 * previews inline, and PDFs, which it offers as a download — and `deny` falls back to the stock
 * blacklist rather than to nothing.
 *
 * That fallback is the case this exists for. `image/svg+xml` is in a stock RocketChat's
 * `FileUpload_MediaTypeBlackList`, `image/*` matches it, and a diagram's best export is an SVG — so a
 * diagram dropped into a chat message negotiated to SVG and came back `400 error-invalid-file-type`.
 * A server that has never been asked must not look more permissive than a real one.
 */
export interface UploadPolicy {
    allow: string[];
    deny: string[];
}

/** Pictures and documents: what a room draws inline, and what it offers as a download. */
const DEFAULT_UPLOAD_ALLOW = ["image/*", "application/pdf"];
/** RocketChat's own default. An SVG is a document that can carry script, and it says so by refusing. */
const DEFAULT_UPLOAD_DENY = ["image/svg+xml"];

/** What the server lets this composer upload, narrowed to what a room can show. */
export function readUploadPolicy(server: Container | undefined): UploadPolicy {
    const raw = server ? config(server).uploads : undefined;
    const value = (raw && typeof raw === "object" ? raw : undefined) as { allow?: unknown; deny?: unknown } | undefined;
    const allow = strings(value?.allow);
    return {
        // An empty whitelist upstream means "no restriction", which is not the same as "send anything
        // at all": a room draws pictures and offers documents, and there is nothing it would do with
        // an `.ics`. So the server's list narrows this composer's intent and never widens it.
        allow: allow.length > 0 ? allow : DEFAULT_UPLOAD_ALLOW,
        // **The record of having asked is the array, not its contents.** An empty `deny` is a server
        // that really has no blacklist — an instance deliberately configured to take SVGs, which is a
        // legal RocketChat — and defaulting that back to the stock list would be this plugin
        // overriding the server's own answer with a guess. A missing or unreadable one is a server
        // nobody has asked yet, and *that* gets the stock list, because a server nobody has asked must
        // not look more permissive than a real one.
        deny: Array.isArray(value?.deny) ? strings(value.deny) : DEFAULT_UPLOAD_DENY
    };
}

function strings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && !!entry) : [];
}

/**
 * The address this server calls itself by, as the mirror read it from `Site_Url`.
 *
 * Quoting needs it and nothing else does: a quote is a link to a message, and RocketChat only turns
 * one into a quote when the link is written against exactly this host (`quote.ts`). Empty when the
 * mirror has not read it yet or the server would not say — which turns quoting off for that message
 * rather than sending a link built on a guess, and an embedded message is then a picture like every
 * other embed, which is the honest fallback rather than a broken quote.
 */
export function readSiteUrl(server: Container | undefined): string {
    const raw = server ? config(server).siteUrl : undefined;
    return typeof raw === "string" ? raw : "";
}

/**
 * Whether *this* message can still be corrected: mine, and inside the window.
 *
 * `now` is passed in rather than read here so that the answer is a pure function of what is on screen
 * — the composer asks at the moment ↑ is pressed, which is the only moment the answer matters.
 *
 * A message whose window has closed is not offered, and that is the whole point of the policy: ↑ on a
 * conversation from this morning should do nothing rather than open a box whose Enter is a failure
 * message. The server checks again regardless; this only decides what to offer.
 */
export function editable(info: MessageInfo, policy: EditPolicy, self: string, now: number, selfId = ""): boolean {
    if (!policy.allowed || !isMine(info, self, selfId)) {
        return false;
    }
    // A message with a file on it is the file, and its text is the caption RocketChat stores beside
    // it; rewriting that through `chat.update` is not what the gesture means.
    if (info.hasFile) {
        return false;
    }
    if (policy.minutes === 0) {
        return true;
    }
    const at = Date.parse(info.at);
    return Number.isFinite(at) && now - at < policy.minutes * 60_000;
}
