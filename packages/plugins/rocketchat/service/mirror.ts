import { WarnOnce, sameConfig } from "@note/plugin-sdk-server";
import type { JobControl, Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import { configOf, type BlobSafety, type Container } from "@note/protocol";
import { findEmbeds } from "@note/editor-model";
import type { RoomHints } from "./realtime.js";
import { doing } from "./heap-watch.js";
import { RocketChatSource } from "./rocketchat.js";
import { fromRocketChat } from "../src/lib/outbound.js";
import { emojiFor } from "../src/lib/emoji.js";
import { readableText } from "../src/lib/preview.js";
import { embedQuotes, quoteBlock, quotedIds } from "../src/lib/quote.js";
import type { UiBlock } from "../src/lib/uikit.js";
import { pictureLabel, sniffImage, type ChatPicture } from "../src/lib/pictures.js";
import {
    groupOf,
    missingCredential,
    previewFor,
    readSettings,
    trustsFiles,
    wordsOf,
    type ChatAccountSettings,
    type ChatAttachment,
    type ChatMessage,
    type ChatRoom,
    type ChatSource,
    type ChatUser,
    type RoomGroup
} from "./source.js";

/**
 * Mirroring a RocketChat server into the tree (§7.7): server → section → room → message.
 *
 * Deliberately the same shape as the mail mirror, down to the locking, because they are the same job:
 * read somebody else's system, make containers out of it, never fetch everything, and be safe to run
 * again at any moment. Where the two differ is only what the upstream calls things.
 *
 * **The containers are the state.** No cursor file, no local database — how far a room has been read
 * is `config.lastSync` on the room container. A restarted service reconciles from the tree.
 *
 * **The sections are containers too.** RocketChat's own sidebar groups a person's rooms into
 * discussions, channels and direct messages, and so does this: three folders under the server, each
 * created the first time a room belongs in it. A flat list of forty rooms is what the tree looked
 * like before, and a discussion in it was indistinguishable from a channel called `SW6wkYhYKkPCQnyd2`.
 */

export interface ChatMessageConfig {
    messageId: string;
    at: string;
    authorId: string;
    authorName: string;
    username: string;
    hasFile: boolean;
    /**
     * Whether the message says anything — false for a picture posted on its own.
     *
     * The same kind of claim as `hasFile`, and there for the same reason: a transcript reads the text of
     * every message it is about to draw, in one batch, and a message with no text has no content
     * document for that batch to be answered from. The desktop and Android copies answer the batch
     * only when they hold every body in it, so one screenshot on a page sent the whole page's texts
     * over the network on every open. Knowing there is nothing to read is cheaper than asking.
     * Absent on rows written before it existed, which a reader takes as "may have text".
     */
    hasText: boolean;
    /** The message this replies to, when it is inside a thread. */
    threadId?: string;
    replyCount?: number;
    reactions?: { emoji: string; usernames: string[] }[];
    editedAt?: string;
    /**
     * What the person wrote, when this message was sent from Note (ADR 0025).
     *
     * RocketChat holds a translation of it — pipes flattened, every embed an uploaded picture — and
     * this is the original, with its embeds. Present means the body is this rather than RocketChat's
     * text, so a pass that finds nothing new must keep it, and an import that rewrites the room must
     * put it back.
     */
    written?: string;
    /**
     * The translation RocketChat was sent for {@link written}. An upstream edit that still says exactly
     * this is one made from Note, which updated both, and the written version stands.
     */
    sent?: string;
    /**
     * The other upstream messages this one became. Every attachment after the first is a message of
     * its own in RocketChat (`RocketChatSource.upload`), and here they are all this one.
     */
    alsoMessageIds?: string[];
    /**
     * What an app drew in the message — buttons, menus, a poll's options — for the browser to draw
     * and press (ADR 0230). Rewritten whenever the app rewrites the message, which for a poll is every
     * vote; bounded by `BLOCKS_LIMIT`, so it is a value that is replaced and does not grow (ADR 0110).
     */
    blocks?: UiBlock[];
    /**
     * Pictures the message shows from a URL — a Giphy GIF, a link to a picture, an app's image block
     * (`../src/lib/pictures.ts`). Each is fetched once and filed under the message as a file whose
     * `remoteUrl` is this `url`; one that could not be fetched is drawn as a link to it instead.
     * `hasFile` is true whenever this is non-empty, so the transcript looks under the message.
     */
    pictures?: ChatPicture[];
}

/** How much of a room an import asks for (ADR 0069). */
export type ImportDepth =
    /** The account's configured window — `recent`, 100 by default. What opening a room costs. */
    | "window"
    /** From now back to the room's first message. Asked for by a person, paced, and slow. */
    | "full";

/**
 * What one import did.
 *
 * `cancelled` is about the *fetching* only. Writing is not interruptible, and deliberately so: an
 * import discards what was there before it writes, so a write stopped half way would leave a room
 * holding its oldest messages and none of its newest — which is the shape of the bug this whole
 * decision exists to remove.
 */
export interface ImportReport {
    added: number;
    reachedStart: boolean;
    cancelled: boolean;
}

/**
 * Where a running import has got to, for the conversation to say so (ADR 0179).
 *
 * `reading` is the paced walk back through RocketChat; `writing` begins with the discard and counts
 * the messages written again, out of `total`. Reported rather than written onto the room: a count
 * that moves every second would be a container update per second to every window watching the room,
 * which is precisely the kind of traffic this is meant to keep off them.
 */
export interface ImportProgress {
    phase: "reading" | "writing";
    read: number;
    written: number;
    total: number;
}

/**
 * The backstop on a whole-room fetch: fifty messages a page, so this is a hundred thousand of them.
 *
 * Not a limit anybody should reach — a room that long is a room whose beginning nobody needs — but a
 * loop that talks to somebody else's server has to have a number in it somewhere.
 */
const MAX_PAGES = 2000;

/** What {@link ChatMirror.importRoom} is asked. */
export interface ImportOptions {
    depth: ImportDepth;
    job?: JobControl;
    /** Told as the import moves, so a person watching the room can be shown how far it has got. */
    progress?: (state: ImportProgress) => void;
}

/** The container type a room's messages are. What an import discards, and what it writes again. */
const messageType = "rocketchat-message";

/** What a section container is: one of RocketChat's three sidebar groups, and its title. */
const SECTIONS: Record<RoomGroup, { title: string; icon: string }> = {
    discussions: { title: "Discussions", icon: "messages-square" },
    channels: { title: "Channels", icon: "hash" },
    direct: { title: "Direct messages", icon: "users" }
};

function textAt(container: Container, key: string): string | undefined {
    const value = configOf(container)[key];
    return typeof value === "string" ? value : undefined;
}

/**
 * The title of a message container.
 *
 * A chat message has no subject, so it is titled with its own first line, clipped. That is what makes
 * it findable in search results and legible in the tree — the alternative is a thousand rows called
 * "Message", which is a thousand rows nobody can tell apart.
 */
export function titleOf(message: ChatMessage): string {
    const firstLine = (text: string) =>
        // A quote link is a card, not words: a forward is nothing else, and was titled with its URL.
        text
            .replace(/\[\s*]\(\S+?\)/g, "")
            .split("\n")
            .find((line) => line.trim().length > 0)
            ?.trim() ?? "";
    const line = firstLine(wordsOf(message)) || firstLine(message.quotes?.[0]?.text ?? "");
    const clipped = line.length > 80 ? `${line.slice(0, 79)}…` : line;
    const file = message.file ?? message.quotes?.[0]?.files[0];
    const picture = message.pictures?.[0];
    return clipped || (file ? file.name : picture ? pictureLabel(picture) : NO_TEXT);
}

/**
 * The message as this mirror stores it: with the file a **forward** carried, when it has none of its own.
 *
 * A forwarded picture is the forward's picture — RocketChat's own client draws it inside the card, and
 * a forward that showed only the words of a screenshot would be showing nothing. Only for a quote this
 * mirror does not hold: one it does is drawn as an embed of the original, file and all.
 */
function withQuotedFile(message: ChatMessage, stored: Map<string, Container>): ChatMessage {
    if (message.file) {
        return message;
    }
    const file = message.quotes?.find((quote) => !stored.has(quote.messageId))?.files[0];
    return file ? { ...message, file } : message;
}

/** The title of a message that has neither words nor a file. */
const NO_TEXT = "(no text)";

/**
 * Stamped on a room once every message in it says whether it has text (`ChatMirror.recordFacts`).
 * A number, so a later fact can ask for another pass.
 */
const FACTS_KEY = "messageFacts";
const FACTS_VERSION = 1;

/**
 * Stamped on a room once no message in it is still titled with a bare quote link — what a forward was
 * stored as before the mirror read the quote RocketChat attached to it (`ChatMirror.rereadQuotes`).
 */
const QUOTES_KEY = "quotesRead";
/** A title that starts with a quote link: the forward, or the quoting reply, stored before quotes were read. */
const BARE_QUOTE_TITLE = /^\[\s*\]\(\S*[?&]msg=/;
/**
 * How many such messages one turn asks the server about. Each is a `chat.getMessage`, and RocketChat
 * allows ten a minute by default, so a room with a hundred would otherwise hold the server's queue for
 * ten minutes. The rest are left for the next pass, and the room is stamped only once none are left.
 */
const QUOTES_PER_TURN = 5;

/**
 * Stamped on a room once every file mirrored into it is marked safe (`ChatMirror.trustFiles`), and
 * taken off again while the server does not trust its files, so that turning it back on catches up
 * what arrived in between.
 */
const TRUSTED_KEY = "filesTrusted";

/**
 * What a file from this server is stored as (§3.4). The platform's rule is `unsafe` for whatever a
 * mirror brings in; the account's `trustFiles` setting is how a person says this server is not that.
 */
function fileSafety(server: Container): BlobSafety {
    return trustsFiles(configOf(server)) ? "safe" : "unsafe";
}

/** `#` public, a lock for private, a person for a direct message, a speech bubble for a discussion. */
function iconOf(room: ChatRoom): string {
    if (room.parentRoomId) {
        return "message-square-text";
    }
    return room.kind === "c" ? "hash" : room.kind === "p" ? "lock" : "user";
}

/**
 * Which (emoji, person) pairs are on a message now that were not last time.
 *
 * A set difference rather than a count, and that is the point: RocketChat reports a message's whole
 * reaction map every time, so "three now, two before" tells you one arrived and not which — and a
 * person removing one reaction while another adds a different one nets to zero. Pairs make both
 * cases right, and make the dedupe key that follows from them unique per thing that happened.
 *
 * Removals are deliberately not reported. There is no "unreacted" trigger because there is no
 * workflow anybody has described that wants one, and a trigger nobody uses is a subscription that
 * fires anyway.
 */
export function newReactions(
    before: unknown,
    after: readonly { emoji: string; usernames: string[] }[]
): { emoji: string; username: string }[] {
    const key = (emoji: string, username: string): string => `${emoji}\u0000${username}`;
    // `before` is whatever is in `container.config` — written by some build of this plugin, possibly
    // one older than this field. Read rather than trusted, like every value that has been through the
    // platform and back.
    const had = new Set(stored(before).flatMap((entry) => entry.usernames.map((name) => key(entry.emoji, name))));
    return after.flatMap((entry) =>
        entry.usernames
            .filter((name) => !had.has(key(entry.emoji, name)))
            .map((name) => ({ emoji: entry.emoji, username: name }))
    );
}

/**
 * Whether a message this mirror has not stored yet is something that has **just been said**.
 *
 * `chat.syncMessages` answers with every message whose `_updatedAt` moved, and RocketChat moves it on
 * far more than a new message: somebody changing their display name rewrites `u.name` on every
 * message they ever wrote. A message outside the stored window then looks new here, and the delivery
 * key that would have held it back is forgotten after an hour — so one rename announced every old
 * message that mentioned you. A message said before the last pass read the room is history, and an
 * edited one is a correction, not news; both are stored and neither is announced.
 */
export function isNews(message: Pick<ChatMessage, "at" | "editedAt">, mark: string): boolean {
    if (message.editedAt) {
        return false;
    }
    const at = Date.parse(message.at);
    const since = Date.parse(mark);
    return Number.isNaN(at) || Number.isNaN(since) || at > since;
}

/**
 * When the oldest message a room holds was said — the start of its window — or `undefined` when it
 * holds none. Read from `stored`, which reaches at least one page past the oldest message a pass is
 * writing, so it either finds the window's start or a message older than everything being written.
 *
 * A message mirrored for a search hit is not the window (ADR 0062): it sits at the end of the tree
 * however old it is, and counting it would open the window back to whenever it was said.
 */
export function windowStart(stored: Map<string, Container>): number | undefined {
    let start: number | undefined;
    for (const child of stored.values()) {
        if (configOf(child).viaSearch === true) {
            continue;
        }
        const at = Date.parse(textAt(child, "at") ?? "");
        if (!Number.isNaN(at) && (start === undefined || at < start)) {
            start = at;
        }
    }
    return start;
}

/** Whether a message was said before the window starts, and so has no place in it. */
export function before(message: Pick<ChatMessage, "at">, start: number | undefined): boolean {
    const at = Date.parse(message.at);
    return start !== undefined && !Number.isNaN(at) && at < start;
}

/**
 * A burst off the socket as the write loop wants it: each message once, as its **last** frame said
 * it — an edit and then a reaction are two frames of one message — and oldest first, as a read of the
 * room answers.
 */
export function arrivedInOrder(batch: readonly ChatMessage[]): ChatMessage[] {
    const latest = new Map<string, ChatMessage>();
    for (const message of batch) {
        latest.delete(message.id);
        latest.set(message.id, message);
    }
    return [...latest.values()].sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
}

/** The reactions as they were last stored, with anything unrecognisable dropped. */
function stored(value: unknown): { emoji: string; usernames: string[] }[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.flatMap((entry: unknown) => {
        if (entry === null || typeof entry !== "object") {
            return [];
        }
        const { emoji, usernames } = entry as { emoji?: unknown; usernames?: unknown };
        if (typeof emoji !== "string" || !Array.isArray(usernames)) {
            return [];
        }
        return [{ emoji, usernames: usernames.filter((name): name is string => typeof name === "string") }];
    });
}

/** A message's two dates for the platform's columns: when it was said, and its edit if it has one. */
function sourceDates(message: ChatMessage): { sourceCreatedAt?: string; sourceUpdatedAt?: string } {
    return {
        ...(message.at ? { sourceCreatedAt: message.at } : {}),
        ...(message.editedAt ? { sourceUpdatedAt: message.editedAt } : {})
    };
}

/** A message written in Note, carried across an import that rewrites its room (ADR 0025). */
interface WrittenMessage {
    text: string;
    sent?: string;
    alsoMessageIds: string[];
    /** The containers embedded in it, parked in a holder while the room is rewritten. */
    children: string[];
}

/**
 * Where a full import parks the containers embedded in messages written here while it rewrites the
 * room: a `rocketchat-draft`, because a room may hold only messages and drafts and a draft may hold
 * what a message holds — files and tables. The room itself refused a file (400: "A File cannot be put
 * inside a channel"), which failed the whole import of any room a picture had been sent into.
 *
 * Marked as already having become a message (`sending.adoptedAs`), which is what every reader of
 * drafts already passes over: the composer does not offer it, the conversation does not draw it as
 * on its way, and the courier does not send it. It carries the map of what belongs where (`aside`),
 * so an import that stopped before putting everything back is finished by the next one.
 */
const asideMark = "import-aside";

function asideOf(container: Container): Record<string, WrittenMessage> | undefined {
    const config = configOf(container);
    const sending = config.sending as { adoptedAs?: unknown } | undefined;
    if (container.type !== "rocketchat-draft" || sending?.adoptedAs !== asideMark) {
        return undefined;
    }
    const aside = config.aside;
    return aside && typeof aside === "object" ? (aside as Record<string, WrittenMessage>) : {};
}

/** The upstream ids a message written in Note absorbed besides its own. */
function absorbedIds(container: Container): string[] {
    const ids = (configOf(container) as Partial<ChatMessageConfig>).alsoMessageIds;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/** Whether a message body has any words in it — what `hasText` records. */
export function saysSomething(markdown: string): boolean {
    return markdown.trim().length > 0;
}

function messageConfig(message: ChatMessage): ChatMessageConfig {
    return {
        messageId: message.id,
        at: message.at,
        authorId: message.authorId,
        authorName: message.authorName,
        username: message.username,
        hasFile: message.file !== undefined || (message.pictures?.length ?? 0) > 0,
        hasText: saysSomething(wordsOf(message)),
        ...(message.threadId ? { threadId: message.threadId } : {}),
        ...(message.replyCount > 0 ? { replyCount: message.replyCount } : {}),
        ...(message.reactions.length > 0 ? { reactions: message.reactions } : {}),
        ...(message.editedAt ? { editedAt: message.editedAt } : {}),
        ...(message.blocks?.length ? { blocks: message.blocks } : {}),
        ...(message.pictures?.length ? { pictures: message.pictures } : {})
    };
}

/**
 * A message written in Note keeps what was written (ADR 0025), and that is not RocketChat's rendering
 * of it: the pictures RocketChat found in its links are not drawn over what the person wrote.
 */
function writtenConfig(config: ChatMessageConfig): ChatMessageConfig {
    const rest = { ...config };
    delete rest.pictures;
    return rest;
}

/**
 * Whether a patch would move either of the source's dates, so a pass that learnt nothing writes
 * nothing (ADR 0184).
 *
 * The same rule `same` applies to configuration, one level out: this mirror runs a listing pass every
 * fifteen minutes over every room, and a patch that rewrites a date to the value it already holds is
 * a revision, a change frame and a reindex per room per pass.
 */
function datesMoved(container: Container, dates: { sourceCreatedAt?: string; sourceUpdatedAt?: string }): boolean {
    const differs = (was: string | null, now: string | undefined): boolean =>
        now !== undefined && (was === null || Date.parse(was) !== Date.parse(now));
    return (
        differs(container.sourceCreatedAt, dates.sourceCreatedAt) ||
        differs(container.sourceUpdatedAt, dates.sourceUpdatedAt)
    );
}

/** One custom emoji as the server container holds it (`ChatMirror.syncCustomEmoji`). */
interface CustomEmojiEntry {
    id: string;
    blobId: string;
    aliases?: string[];
    updatedAt: string;
}

function readCustomEmojiConfig(value: unknown): Record<string, CustomEmojiEntry> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return {};
    }
    const out: Record<string, CustomEmojiEntry> = {};
    for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
        const entry = (raw ?? {}) as Partial<CustomEmojiEntry>;
        if (typeof entry.id === "string" && typeof entry.blobId === "string") {
            out[name] = {
                id: entry.id,
                blobId: entry.blobId,
                ...(Array.isArray(entry.aliases)
                    ? { aliases: entry.aliases.filter((a) => typeof a === "string") }
                    : {}),
                updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : ""
            };
        }
    }
    return out;
}

/**
 * Whether two configs say the same thing, so a pass that changed nothing writes nothing.
 *
 * `sameConfig` and not `JSON.stringify`, because the left side has been through Postgres `jsonb` and
 * come back with its keys in a different order — see the note on `sameConfig` itself.
 */
/** Pages of a room's backlog written per turn of a pass (`syncRoom`). */
const CATCH_UP_PAGES = 5;

/** A picture's host, for a log line: the rest of its address can be somebody's token. */
function hostOf(url: string): string {
    try {
        return new URL(url).host || "the chat server";
    } catch {
        return "an address that does not parse";
    }
}

function same(left: unknown, right: unknown): boolean {
    return sameConfig(left, right);
}

/**
 * The upstream room a mirrored container stands for, read back out of its own config.
 *
 * Needed because history is fetched for rooms the listing pass is not currently looking at: somebody
 * scrolling upwards asks for one room's past, and re-listing the account to find out what kind of room
 * it is would be a request to learn what the container already says.
 */
export function roomOf(container: Container): ChatRoom {
    const config = configOf(container);
    return {
        id: textAt(container, "channelId") ?? "",
        name: container.title,
        kind: textAt(container, "kind") ?? "c",
        parentRoomId: textAt(container, "parentRoomId"),
        topic: textAt(container, "topic") ?? "",
        unread: typeof config.unread === "number" ? config.unread : 0,
        // Mirrored since the rail began sorting by it. It changes once per message, which is also
        // when the room gains a child and its unread count moves, so the revision it costs arrives
        // alongside two the room was already paying for.
        lastAt: textAt(container, "lastAt"),
        // Read back off the container rather than out of `config`: the room's creation date is one of
        // the platform's own columns now (ADR 0184), and a second copy in the configuration would be
        // a second answer to keep in step.
        createdAt: container.sourceCreatedAt ?? undefined
    };
}

/**
 * How many rooms one upstream search asks (ADR 0062).
 *
 * RocketChat's message search is **per room** — `chat.search` takes a `roomId`, and there is no
 * endpoint that spans the rooms an account is in — so searching "the server" is a request per room,
 * and an account in ninety rooms would mean ninety requests every time somebody stops typing.
 *
 * Twelve rather than a smaller number because of what the bound costs when it bites: a person who
 * searches their whole chat and is not shown the one channel the words are actually in reads that as
 * "the search is broken", not as "the search was bounded". Twelve covers an ordinary account outright
 * and, run a few at a time, costs about as long as one request.
 */
export const maxSearchRooms = 12;

/**
 * Which rooms one upstream search asks, most recently spoken in first.
 *
 * The container decides the field: a **room** is itself and nothing else; a **section** is the rooms
 * in it, so `Ctrl+F` in Direct messages searches the people and not the channels; a **server** is
 * everything, narrowed to the ones that are alive. Recency rather than unread or the alphabet,
 * because something said last week was overwhelmingly said in a room somebody is still in the middle
 * of — and the alphabet would mean every search on this account asked the same eight rooms.
 */
export function roomsToSearch(container: Container, containerType: string, rooms: ChatRoom[]): ChatRoom[] {
    if (containerType === "rocketchat-channel") {
        // From the container's own config rather than from the listing: a conversation the account
        // has closed is not in the listing at all, and it is still a room somebody has open in a tab.
        return [roomOf(container)];
    }
    const group = textAt(container, "group");
    const wanted = group ? rooms.filter((room) => groupOf(room) === (group as RoomGroup)) : rooms;
    return [...wanted]
        .sort((left, right) => (right.lastAt ?? "").localeCompare(left.lastAt ?? ""))
        .slice(0, maxSearchRooms);
}

export interface MirrorDeps {
    client: PluginServiceClient;
    logger: Logger;
    /** Injected so the mirror can be tested against a fake server. */
    connect?: (settings: ReturnType<typeof readSettings>) => ChatSource;
    /**
     * Whether a pass also fetches the newest page of every room nobody has opened yet, in the
     * background, one room at a time. The service turns it on; tests that are about something else
     * leave it off, so a pass stays the one thing they are measuring.
     */
    firstPages?: boolean;
}

/**
 * How long a room whose last message has not moved goes without being asked what changed in it.
 *
 * Edits and reactions leave a room's last message where it was, so "nothing new was said" is not
 * "nothing changed". The socket carries both while it is up; this is how long one made while it was
 * down can go unseen.
 */
const rereadQuietRoomMs = 60 * 60_000;

/** Which end of a server's queue a turn joins; see `ChatMirror.queues`. */
type Lane = "now" | "later";

/** What a pass's listing turn hands the rest of the pass: the open session and every room's row. */
interface ServerListing {
    server: Container;
    settings: ChatAccountSettings;
    source: ChatSource;
    listed: { room: ChatRoom; containerId: string }[];
    containers: Container[];
    speakers: Set<string>;
}

interface ServerQueue {
    busy: boolean;
    now: (() => Promise<void>)[];
    later: (() => Promise<void>)[];
    /** Told when the queue next has nothing running and nothing waiting. */
    drained: (() => void)[];
}

/**
 * Mirrors RocketChat accounts into containers: sections, rooms, the messages of rooms that have been
 * opened, people, faces and custom emoji.
 */
export class ChatMirror {
    /**
     * Which rooms a pass has read, and what their last message was when it did.
     *
     * In memory, not on the container: writing it there would be a revision per room per pass on a
     * container this service listens to. A restarted service simply reads every room once.
     */
    private readonly lastRead = new Map<string, { lastAt: string | undefined; at: number }>();
    /** Rooms whose first page is already queued, so two passes do not queue it twice. */
    private readonly queued = new Set<string>();
    /** One pass per server at a time; see the mail mirror, where the overlapping-pass bug was found. */
    private readonly running = new Map<string, Promise<void>>();
    /**
     * Everything that writes messages for one server, one turn at a time.
     *
     * Two things ask for messages — a pass and a reader opening or scrolling a room — and they must not
     * be in the same room at the same time. Both read "what is already stored", decide what is missing
     * and create it, so overlapping them stores the same page twice: a hundred and forty messages
     * mirrored as three hundred, which is what this looked like before the queue existed.
     *
     * **Two lanes, because one made messages minutes late** (ADR 0069). A message the socket announced
     * waited behind whatever was queued, and what was queued could be a pass asking about every person
     * at ten requests a minute, or a whole room's history. `now` is somebody waiting: an event, a room
     * being opened, a search hit. `later` is a pass and the first pages it queues, a turn per room so
     * that a message waits for one room's read and not for all of them. A turn is never interrupted.
     */
    private readonly queues = new Map<string, ServerQueue>();
    /** Messages off the socket waiting for their room's turn, and the turn they are waiting for. */
    private readonly arriving = new Map<string, { batch: ChatMessage[]; done: Promise<void> }>();
    /**
     * How many times the socket has written into each room container. The mark does not move for
     * those writes, so this is how an import tells that the room gained messages behind its back.
     */
    private readonly arrivals = new Map<string, number>();
    /** `serverId roomId → container id`, so an event does not walk the whole server to find its room. */
    private readonly roomIds = new Map<string, string>();
    /**
     * Faces, people and the server's settings: a pass's slow end, in a line of its own.
     *
     * It writes no message, so it has no reason to hold the queue — and `users.info` for everybody the
     * account has seen, at ten a minute, was the three minutes every incoming message sat behind.
     */
    private readonly peopleLine = new Map<string, Promise<unknown>>();
    /** The first pages a pass queued, fetched one room after another, per server. */
    private readonly firstPageLine = new Map<string, Promise<unknown>>();

    /** Said once per container and reason, not on every pass: see {@link WarnOnce}. */
    private readonly unconfigured: WarnOnce;

    constructor(private readonly deps: MirrorDeps) {
        this.unconfigured = new WarnOnce(deps.logger);
    }

    /** Runs `work` alone among this server's turns, after the `now` turns queued before it. */
    /** A connection to the chat server, saying what it skips through this mirror's logger. */
    private connect(settings: ChatAccountSettings): ChatSource {
        const injected = this.deps.connect?.(settings);
        if (injected) {
            return injected;
        }
        const source = new RocketChatSource(settings);
        source.log = (message, error) => this.deps.logger.warn(message, error);
        return source;
    }

    private serialize<T>(serverId: string, work: () => Promise<T>, lane: Lane = "now"): Promise<T> {
        const queue = this.queues.get(serverId) ?? { busy: false, now: [], later: [], drained: [] };
        this.queues.set(serverId, queue);
        return new Promise<T>((resolve, reject) => {
            queue[lane].push(() => Promise.resolve().then(work).then(resolve, reject));
            this.nextTurn(queue);
        });
    }

    private nextTurn(queue: ServerQueue): void {
        if (queue.busy) {
            return;
        }
        const turn = queue.now.shift() ?? queue.later.shift();
        if (!turn) {
            for (const done of queue.drained.splice(0)) {
                done();
            }
            return;
        }
        queue.busy = true;
        void turn().finally(() => {
            queue.busy = false;
            this.nextTurn(queue);
        });
    }

    /** Runs `work` after what is already in this line for this server, whether that succeeded or not. */
    private inLine<T>(line: Map<string, Promise<unknown>>, serverId: string, work: () => Promise<T>): Promise<T> {
        const previous = line.get(serverId) ?? Promise.resolve();
        const next = previous.then(work, work);
        line.set(
            serverId,
            next.catch(() => undefined)
        );
        return next;
    }

    /**
     * Every server, unless the caller says otherwise.
     *
     * `skip` is how realtime pays for itself (ADR 0069): a server whose socket is open has already
     * been told about everything that happened, so the scheduled pass over it is a listing request
     * and a request per room for nothing. The service still runs a full pass over it now and then —
     * the socket can be open and behind, and only a listing notices a room renamed while it was down.
     */
    async syncAll(skip?: (server: Container) => boolean): Promise<void> {
        for await (const server of this.deps.client.iterateByType("rocketchat-server")) {
            if (skip?.(server)) {
                continue;
            }
            try {
                await this.syncServer(server.id);
            } catch (error) {
                this.deps.logger.warn(`could not mirror ${server.title}`, error);
            }
        }
    }

    /**
     * One room, because the server said something happened in it (ADR 0069).
     *
     * The realtime counterpart of {@link syncServer}, and the reason a socket is worth having: a pass
     * is a listing plus a request per room, and this is one request against the mark that room
     * already carries. Everything it stores goes through the same writer, in the same queue, as a
     * polled message — the socket decides *when* to look, never *what* to write.
     *
     * A room with no container is the one event that costs a whole pass. Which section it belongs
     * under, what it is called and whether it is a discussion are things only a listing knows.
     */
    async syncOneRoom(
        serverId: string,
        roomId: string,
        hints: RoomHints = {},
        options: { read?: boolean } = {}
    ): Promise<void> {
        const read = await this.serialize(serverId, () =>
            this.readOneRoom(serverId, roomId, hints, options.read ?? true)
        );
        await this.afterRead(serverId, read);
    }

    /**
     * Messages the realtime socket carried, written exactly as a read of the room would have written
     * them — by {@link writeRoom}, in a turn of the same queue — and without asking RocketChat for
     * them again (ADR 0069).
     *
     * **A burst is one turn.** Messages for a room that arrive while its turn is still waiting join it,
     * so three quick messages cost one look at what the room holds rather than three, and nothing is
     * held back on a timer to get there.
     */
    applyMessages(serverId: string, roomId: string, messages: ChatMessage[]): Promise<void> {
        doing(`realtime: ${messages.length} message(s) for room ${roomId}`);
        const key = `${serverId} ${roomId}`;
        const waiting = this.arriving.get(key);
        if (waiting) {
            waiting.batch.push(...messages);
            return waiting.done;
        }
        const batch = [...messages];
        const done = this.serialize(serverId, () => {
            // From here on a new arrival starts a turn of its own: this one has already read its batch.
            this.arriving.delete(key);
            return this.writeArrived(serverId, roomId, arrivedInOrder(batch));
        }).then((read) => this.afterRead(serverId, read));
        this.arriving.set(key, { batch, done });
        return done;
    }

    /** What both kinds of read do once their turn is over. */
    private async afterRead(serverId: string, read: Set<string> | "unknown room" | undefined): Promise<void> {
        if (read === "unknown room") {
            await this.syncServer(serverId);
            return;
        }
        if (read) {
            // After the turn, not inside it: the message is already stored, and a person the account
            // has never seen is one `users.info` that may be waiting on the limiter.
            await this.meetSpeakers(serverId, read, { onlyNew: true });
        }
    }

    /**
     * The room an event is about, with what the event said written onto it — or why there is nothing
     * more to do: no credential, a room the tree does not have yet, or one nobody has opened.
     */
    private async openRoom(
        serverId: string,
        roomId: string,
        hints: RoomHints
    ): Promise<
        { server: Container; settings: ChatAccountSettings; container: Container } | "unknown room" | undefined
    > {
        const server = await this.deps.client.getContainer(serverId);
        const secrets = await this.deps.client.getSecrets(serverId);
        const settings = readSettings(configOf(server), secrets);
        if (missingCredential(settings)) {
            return undefined;
        }
        const room = await this.locateRoom(serverId, roomId);
        if (!room) {
            return "unknown room";
        }

        const container = await this.applyHints(room, hints);
        if (!textAt(container, "lastSync")) {
            // Nobody has opened this room, so there is no window to extend — §7.7's rule, and it holds
            // however the news arrived. The unread count above is the whole of what a room like this
            // learns from an event, and it is what the sidebar badge is drawn from.
            return undefined;
        }
        return { server, settings, container };
    }

    private async readOneRoom(
        serverId: string,
        roomId: string,
        hints: RoomHints,
        read: boolean
    ): Promise<Set<string> | "unknown room" | undefined> {
        const opened = await this.openRoom(serverId, roomId, hints);
        if (typeof opened !== "object") {
            return opened;
        }
        if (!read) {
            // What the event said is written; what was said in the room came with the message frames.
            return undefined;
        }
        const source = this.connect(opened.settings);
        try {
            const speakers = new Set<string>();
            await this.syncRoom(
                source,
                roomOf(opened.container),
                opened.container,
                opened.settings.recent,
                speakers,
                opened.server
            );
            return speakers;
        } finally {
            await source.close();
        }
    }

    /**
     * The writing half of {@link applyMessages}: the room's own mark is left where it is.
     *
     * The mark says "everything before this has been read", and a socket cannot promise that — a frame
     * can be lost with the socket still open, and RocketChat can publish two concurrent writes out of
     * order. So the next read of the room asks from the old mark, finds these messages already here,
     * and writes nothing for them; what the socket missed, it finds.
     */
    private async writeArrived(
        serverId: string,
        roomId: string,
        messages: ChatMessage[]
    ): Promise<Set<string> | "unknown room" | undefined> {
        const newest = messages.reduce<ChatMessage | undefined>(
            (latest, message) => (!latest || message.at > latest.at ? message : latest),
            undefined
        );
        // The preview comes off the message that is already in hand (ADR 0069): the socket carried the
        // whole document, so the row's second line costs nothing and is there before the next listing.
        const opened = await this.openRoom(
            serverId,
            roomId,
            newest ? { lastAt: newest.at, ...previewFor(newest) } : {}
        );
        if (typeof opened !== "object") {
            return opened;
        }
        // What an import collecting this room's pages right now has to know it missed (`writeImport`).
        this.arrivals.set(opened.container.id, (this.arrivals.get(opened.container.id) ?? 0) + 1);
        // No request is made through this unless a message brings a file, or the account's own handle
        // is not known yet — the session is shared, so `whoami` is usually free.
        const source = this.connect(opened.settings);
        try {
            const speakers = new Set<string>();
            const mark = textAt(opened.container, "lastSync") ?? "";
            await this.writeRoom(
                source,
                roomOf(opened.container),
                opened.container,
                { messages, deletedIds: [] },
                mark,
                speakers,
                opened.server
            );
            return speakers;
        } finally {
            await source.close();
        }
    }

    /**
     * The container for an upstream room, remembered once found.
     *
     * Finding it is a walk of every section of the server and every room in each, and it was made on
     * every realtime event. Remembered by id and checked on the way out — still this room, and not
     * trashed — so a room that has moved or gone is walked for again rather than written into.
     */
    private async locateRoom(serverId: string, roomId: string): Promise<Container | undefined> {
        const key = `${serverId} ${roomId}`;
        const known = this.roomIds.get(key);
        if (known) {
            const container = await this.deps.client.getContainer(known).catch(() => undefined);
            if (container && !container.deletedAt && textAt(container, "channelId") === roomId) {
                return container;
            }
            this.roomIds.delete(key);
        }
        const { room } = await this.findRoom(serverId, roomId);
        if (room) {
            this.roomIds.set(key, room.id);
        }
        return room;
    }

    /**
     * Faces and people for whoever was just heard from, in the people line rather than the queue.
     *
     * `onlyNew` asks only about people there is no container for yet — what an event or an import
     * wants, because a request per participant per message is the one way a socket could cost more
     * than the poll it replaced. A pass asks about everybody, which is what keeps a status from going
     * stale, and refreshes the server's settings while it is here.
     */
    private meetSpeakers(
        serverId: string,
        speakers: Set<string>,
        options: { onlyNew?: boolean; settings?: boolean }
    ): Promise<void> {
        return this.inLine(this.peopleLine, serverId, async () => {
            // Read now rather than handed in: avatars are written onto this container, and a copy taken
            // before the wait would put back whatever changed on it meanwhile.
            const server = await this.deps.client.getContainer(serverId);
            const secrets = await this.deps.client.getSecrets(serverId);
            const settings = readSettings(configOf(server), secrets);
            const source = this.connect(settings);
            try {
                // Asked of the session rather than read off the config: a token account has no username
                // stored anywhere (ADR 0010), and this is what tells it which messages are its own.
                // A lookup that fails is not an answer. It used to fall back to the typed username and
                // mirror that — which, for an account renamed since it was added, is a handle nobody
                // has any more: every direct message drew this account as a second person, and every
                // reaction it made as somebody else's. The last answer the server gave stands instead.
                const asked = await source.whoami().catch(() => undefined);
                const askedId = await source.whoamiId?.().catch(() => undefined);
                const self = asked ?? (textAt(server, "selfUsername") || settings.username);
                doing(`faces and people for ${speakers.size} speaker(s)`);
                const avatars = await this.syncAvatars(source, server, speakers);
                await this.syncPeople(source, server, speakers, avatars, self, { onlyNew: options.onlyNew ?? false });
                if (options.settings) {
                    await this.syncSettings(source, serverId, asked, askedId);
                    doing("the server's settings and custom emoji");
                    await this.syncCustomEmoji(source, serverId);
                }
            } finally {
                await source.close();
            }
        });
    }

    /**
     * The unread count and the time of the newest message an event carried, written straight through.
     *
     * The only facts realtime writes without asking upstream first, and they are free: both are in the
     * frame. The time is written for rooms nobody has opened too, because the rail sorts every room by
     * it and an unopened room is exactly the one that would otherwise sit where it was.
     *
     * Guarded, because this is a container the service also listens to — an update per event for a
     * number that has not moved is the self-triggering loop the wiki mirror was caught in. The time
     * only ever moves forward: an edit to last week's message arrives with last week's stamp.
     */
    private async applyHints(room: Container, hints: RoomHints): Promise<Container> {
        const config = configOf(room);
        const patch: Record<string, unknown> = {};
        if (hints.unread !== undefined && config.unread !== hints.unread) {
            patch.unread = hints.unread;
        }
        const known = typeof config.lastAt === "string" ? config.lastAt : "";
        if (hints.lastAt && hints.lastAt > known) {
            patch.lastAt = hints.lastAt;
            // The preview moves with the time and never on its own: it describes *that* message, and
            // writing one without the other would put a new line under an old timestamp. An edit to
            // last week's message arrives with last week's stamp and so changes neither, which is
            // right — a room's row is about what is newest, not about what last changed.
            if (hints.lastText !== undefined) {
                patch.lastText = hints.lastText;
                patch.lastBy = hints.lastBy ?? "";
            }
        }
        // The same time on the platform's own column, so a room that has just been spoken in sorts and
        // filters as having changed just now without anybody reading its configuration (ADR 0184).
        const dates = typeof patch.lastAt === "string" ? { sourceUpdatedAt: patch.lastAt } : {};
        if (Object.keys(patch).length === 0) {
            return room;
        }
        return this.deps.client.updateContainer(room.id, { config: { ...config, ...patch }, ...dates });
    }

    /**
     * "I have read this room" (the `read` action): told to RocketChat, then `unread` zeroed on the
     * room's container — **in this server's queue, on the room as it is by then**.
     *
     * The write replaces the room's whole configuration, and so does every other write to it; that is
     * safe only because every other one is made in a turn of the queue, from a copy read inside it.
     * This one used to be made from a copy read **before** the upstream call, outside the queue. The
     * call is one request — or up to a minute, once RocketChat's limiter has spent the endpoint's ten a
     * minute and `limited` waits for the window — and every message that arrived over the socket in
     * the meantime had its time and preview written by {@link applyHints}, and then put back to what
     * they were by `{ ...stale, unread: 0 }`. Nothing wrote them again: the frame RocketChat sends
     * for the read says the count is 0, which it already was. So the conversation showed the message
     * and the rail's row under it went on saying the one before — seen on a phone, where going back
     * from the room *is* the rail — until the next full pass, fifteen minutes on.
     *
     * The upstream call stays **outside** the queue. It can wait out the limiter, and holding the
     * queue for it would hold every message arriving on this server behind a badge.
     */
    async markRead(server: Container, roomContainerId: string, channelId: string): Promise<void> {
        const secrets = await this.deps.client.getSecrets(server.id);
        const settings = readSettings(configOf(server), secrets);
        const source = this.connect(settings);
        try {
            await source.markRead(channelId);
        } finally {
            await source.close();
        }
        await this.serialize(server.id, async () => {
            const room = await this.deps.client.getContainer(roomContainerId);
            const config = configOf(room);
            // Only when there is something to change: an update writes a revision and wakes every
            // browser watching this room, and a room opened twice must not do that twice.
            if (config.unread !== 0) {
                await this.deps.client.updateContainer(room.id, { config: { ...config, unread: 0 } });
            }
        });
    }

    /**
     * Somebody's status, as the server just announced it (`user-status`, ADR 0069's socket).
     *
     * Only for a person already in the people folder. The stream carries every account on the server,
     * and a company's RocketChat is thousands of people this account has never spoken to — making a
     * container for each would be mirroring a directory nobody asked for.
     */
    async applyPresence(serverId: string, username: string, status: string): Promise<void> {
        const personId = await this.personId(serverId, username);
        if (!personId) {
            return;
        }
        const person = await this.deps.client.getContainer(personId).catch(() => undefined);
        if (!person) {
            this.people.delete(serverId);
            return;
        }
        const config = configOf(person);
        if (config.status === status) {
            return;
        }
        await this.deps.client.updateContainer(person.id, { config: { ...config, status } });
    }

    /** `serverId → username → person container`, and when it was read. */
    private readonly people = new Map<string, { at: number; ids: Map<string, string> }>();

    /**
     * Which container a handle is, from a listing kept for a minute.
     *
     * A miss re-reads the folder only once the listing is a minute old: on a big server almost every
     * status change is somebody who is not in it, and a listing per miss would be a request per
     * stranger per status change.
     */
    private async personId(serverId: string, username: string): Promise<string | undefined> {
        const cached = this.people.get(serverId);
        const found = cached?.ids.get(username);
        if (found || (cached && Date.now() - cached.at < 60_000)) {
            return found;
        }
        const ids = new Map<string, string>();
        for await (const child of this.deps.client.iterateChildren(serverId)) {
            if (child.type !== "rocketchat-people") {
                continue;
            }
            for await (const person of this.deps.client.iterateChildren(child.id)) {
                const handle = textAt(person, "username");
                if (handle) {
                    ids.set(handle, person.id);
                }
            }
        }
        this.people.set(serverId, { at: Date.now(), ids });
        return ids.get(username);
    }

    async syncServer(serverId: string): Promise<void> {
        const running = this.running.get(serverId);
        if (running) {
            return running;
        }
        const pass = this.readServer(serverId).finally(() => this.running.delete(serverId));
        this.running.set(serverId, pass);
        return pass;
    }

    /**
     * A pass: the listing in one `later` turn, each room's new messages in a `later` turn of its own,
     * and the people after, in their line (ADR 0069).
     *
     * Split so that nothing anybody is waiting for sits behind it. An event that arrives mid-pass is
     * read after the room being read now, not after every room there is — which, once an hour, is
     * every room this account has opened, at ten `chat.syncMessages` a minute.
     */
    private async readServer(serverId: string): Promise<void> {
        doing(`listing server ${serverId}`);
        const listing = await this.serialize(serverId, () => this.listServer(serverId), "later");
        if (!listing) {
            return;
        }
        const { settings, source, listed, speakers, server } = listing;
        try {
            for (const { room, containerId } of listed) {
                await this.serialize(
                    serverId,
                    async () => {
                        // Read again: a turn that ran since the listing may have moved this room's mark.
                        const container = await this.deps.client.getContainer(containerId).catch(() => undefined);
                        if (!container || !this.worthReading(room, container)) {
                            return;
                        }
                        try {
                            doing(`reading new messages in ${room.name}`);
                            await this.syncRoom(source, room, container, settings.recent, speakers, server);
                        } catch (error) {
                            // One room refusing — a 429 that outlasted its retries, a room this account
                            // was just removed from — is that room's problem. Its mark has not moved, so
                            // the next pass asks the same question again.
                            this.deps.logger.warn(`could not read new messages in ${room.name}`, error);
                        }
                    },
                    "later"
                );
            }
            if (this.deps.firstPages) {
                this.queueFirstPages(serverId, listing.containers);
            }
        } finally {
            await source.close();
        }
        await this.meetSpeakers(serverId, speakers, { settings: true });
        await this.upkeepRooms(serverId, listing.containers, settings.trustFiles);
    }

    /**
     * The once-per-room catching up after a pass, each in a `later` turn of its own and only for a room
     * not yet stamped: what its messages carry, its forwarded messages read again, and its files'
     * trust brought in line with `trusted`. A failure is logged and leaves the room unstamped.
     */
    private async upkeepRooms(serverId: string, containers: Container[], trusted: boolean): Promise<void> {
        for (const room of containers) {
            if (configOf(room)[FACTS_KEY] === FACTS_VERSION) {
                continue;
            }
            // A turn per room, behind everything else: nobody is waiting for this, and a message
            // arriving must not wait for a room's worth of it.
            await this.serialize(serverId, () => this.recordFacts(room.id), "later").catch((error: unknown) => {
                // Unstamped, so the next pass tries this room again.
                this.deps.logger.warn(`could not record what the messages in ${room.title} carry`, error);
            });
        }
        for (const room of containers) {
            if (configOf(room)[QUOTES_KEY] === true) {
                continue;
            }
            await this.serialize(serverId, () => this.rereadQuotes(serverId, room.id), "later").catch(
                (error: unknown) => {
                    this.deps.logger.warn(`could not read the forwarded messages in ${room.title} again`, error);
                }
            );
        }
        for (const room of containers) {
            if ((configOf(room)[TRUSTED_KEY] === true) === trusted) {
                continue;
            }
            await this.serialize(serverId, () => this.trustFiles(room.id, trusted), "later").catch((error: unknown) => {
                this.deps.logger.warn(`could not mark the files in ${room.title} safe`, error);
            });
        }
    }

    /**
     * Marks every file already mirrored into one room safe, once, for a server that trusts its files.
     *
     * Files stored before the setting existed, or while it was off, were stored `unsafe`, and the
     * setting is only worth having if it reaches them too. Walked like `recordFacts`, through the
     * messages that say they carry a file. Never the other way: switching trust off stops marking new
     * files and leaves alone what is already safe, because some of that a person marked by hand. So
     * turning it off only takes the stamp away.
     */
    private async trustFiles(roomId: string, trusted: boolean): Promise<void> {
        doing(`marking the files in ${roomId} ${trusted ? "safe" : "unsafe"}`);
        if (trusted) {
            for await (const message of this.deps.client.iterateChildren(roomId)) {
                if (message.type !== messageType || configOf(message).hasFile !== true) {
                    continue;
                }
                for await (const file of this.deps.client.iterateChildren(message.id)) {
                    const blobId = file.type === "file" ? textAt(file, "blobId") : undefined;
                    if (blobId) {
                        await this.deps.client.setBlobSafety(blobId, file.id, "safe");
                    }
                }
            }
        }
        // Read again rather than spread from the listing's copy: a turn since has likely moved `lastSync`.
        const room = await this.deps.client.getContainer(roomId);
        const config: Record<string, unknown> = { ...configOf(room), [TRUSTED_KEY]: true };
        if (!trusted) {
            delete config[TRUSTED_KEY];
        }
        await this.deps.client.updateContainer(roomId, { config });
    }

    /**
     * `hasText` for the messages of one room mirrored before the mirror wrote it — once per room.
     *
     * A row without it reads as "may have text", which is right for nearly all of them: the title is
     * the first line of the text, so only a message titled after its file or `(no text)` can be
     * saying nothing. Those few are read and marked, and the room is stamped so that no later pass
     * looks again. The stamp goes on the room and not the server because the service answers a change
     * to its server container with a whole pass. Every write here is idempotent.
     */
    private async recordFacts(roomId: string): Promise<void> {
        doing(`recording what the messages in ${roomId} carry`);
        for await (const message of this.deps.client.iterateChildren(roomId)) {
            const config = configOf(message) as Partial<ChatMessageConfig>;
            if (message.type !== messageType || typeof config.hasText === "boolean") {
                continue;
            }
            if (config.hasFile !== true && message.title !== NO_TEXT) {
                continue;
            }
            const { text } = await this.deps.client.getContainerText(message.id);
            await this.deps.client.updateContainer(message.id, {
                config: { ...configOf(message), hasText: saysSomething(text) }
            });
        }
        // Read again rather than spread from the listing's copy: a turn since has likely moved `lastSync`.
        const room = await this.deps.client.getContainer(roomId);
        await this.deps.client.updateContainer(roomId, {
            config: { ...configOf(room), [FACTS_KEY]: FACTS_VERSION }
        });
    }

    /**
     * The messages of one room that were stored as a bare quote link, read again and rewritten — a few
     * per turn, and the room stamped once there are none.
     *
     * A forward is a link to a message in another room and nothing else, and until the mirror read the
     * quote RocketChat attaches to it, that link was all it stored: an invisible anchor in an empty
     * bubble, titled with its own URL. Fixing the reader fixes new forwards only, so the old ones are
     * found by that title and written the way they would be today — body, title and file.
     */
    private async rereadQuotes(serverId: string, roomId: string): Promise<void> {
        doing(`reading the forwarded messages in ${roomId} again`);
        const broken: Container[] = [];
        for await (const message of this.deps.client.iterateChildren(roomId)) {
            const config = configOf(message) as Partial<ChatMessageConfig>;
            if (message.type === messageType && BARE_QUOTE_TITLE.test(message.title) && config.written === undefined) {
                broken.push(message);
            }
        }
        if (broken.length > 0) {
            const server = await this.deps.client.getContainer(serverId);
            const settings = readSettings(configOf(server), await this.deps.client.getSecrets(serverId));
            const source = this.connect(settings);
            try {
                for (const container of broken.slice(0, QUOTES_PER_TURN)) {
                    const messageId = textAt(container, "messageId");
                    const upstream = messageId ? await source.fetchMessage(messageId) : undefined;
                    if (!upstream) {
                        // Gone upstream: what is here is all there will ever be. Titled so that it is
                        // not asked about again.
                        await this.deps.client.updateContainer(container.id, { title: NO_TEXT });
                        continue;
                    }
                    const stored = await this.storedMessages(roomId, { ids: quotedIds(upstream.markdown) });
                    const message = withQuotedFile(upstream, stored);
                    const body = this.bodyOf(message, stored);
                    await this.deps.client.writeContent(container.id, body, "replace");
                    const held = configOf(container) as Partial<ChatMessageConfig>;
                    await this.deps.client.updateContainer(container.id, {
                        title: titleOf(message),
                        config: {
                            ...configOf(container),
                            hasFile: held.hasFile === true || message.file !== undefined,
                            hasText: saysSomething(body)
                        }
                    });
                    if (message.file && held.hasFile !== true) {
                        await this.attachFile(source, container, message, fileSafety(server));
                    }
                }
            } finally {
                await source.close();
            }
            if (broken.length > QUOTES_PER_TURN) {
                return;
            }
        }
        // Read again rather than spread from the listing's copy: a turn since has likely moved `lastSync`.
        const room = await this.deps.client.getContainer(roomId);
        await this.deps.client.updateContainer(roomId, { config: { ...configOf(room), [QUOTES_KEY]: true } });
    }

    /** The first turn of a pass: every room's row, created, moved or renamed to match the listing. */
    private async listServer(serverId: string): Promise<ServerListing | undefined> {
        const server = await this.deps.client.getContainer(serverId);
        const secrets = await this.deps.client.getSecrets(serverId);
        const settings = readSettings(configOf(server), secrets);
        const missing = missingCredential(settings);
        if (missing) {
            this.unconfigured.warn(serverId, `${server.title} is not configured yet: ${missing}; skipping`);
            return undefined;
        }
        this.unconfigured.clear(serverId);

        const source = this.connect(settings);
        try {
            const rooms = await source.listRooms();
            const { sections, existing } = await this.mirroredRooms(serverId);

            /** Everybody who said something in this pass, so their faces can be fetched once at the end. */
            const speakers = new Set<string>();
            const listed: { room: ChatRoom; containerId: string }[] = [];
            const containers: Container[] = [];
            // Every room's row first, and its messages after. The row carries what the rail sorts by,
            // and it used to be written room by room between message reads — so one room's read
            // failing ended the pass there, and every room after it kept a stale `lastAt` and sat in
            // the wrong place in the rail until some later pass happened to get further.
            for (const room of rooms) {
                const section = await this.ensureSection(serverId, groupOf(room), sections);
                const container = await this.ensureRoom(room, section, existing.get(room.id));
                listed.push({ room, containerId: container.id });
                containers.push(container);
                // The other side of a direct message, whether or not they have said anything that is
                // mirrored: the rail draws their face and their status, and both come from here.
                for (const member of room.kind === "d" ? (room.members ?? []) : []) {
                    speakers.add(member);
                }
            }
            return { server, settings, source, listed, containers, speakers };
        } catch (error) {
            await source.close();
            throw error;
        }
    }

    /**
     * What is already mirrored under a server: its sections by group, and every room's row by its
     * upstream id — whether under a section or, in a tree mirrored before sections, under the server.
     */
    private async mirroredRooms(
        serverId: string
    ): Promise<{ sections: Map<RoomGroup, Container>; existing: Map<string, Container> }> {
        const sections = new Map<RoomGroup, Container>();
        const existing = new Map<string, Container>();

        // Two levels, because both shapes exist: sections with rooms under them, and — in a tree
        // mirrored before sections did — rooms directly under the server, which are moved below.
        for await (const child of this.deps.client.iterateChildren(serverId)) {
            if (child.type === "rocketchat-group") {
                const group = textAt(child, "group");
                if (group) {
                    sections.set(group as RoomGroup, child);
                }
                for await (const room of this.deps.client.iterateChildren(child.id)) {
                    const id = textAt(room, "channelId");
                    if (id) {
                        existing.set(id, room);
                    }
                }
                continue;
            }
            const id = textAt(child, "channelId");
            if (id) {
                existing.set(id, child);
            }
        }
        return { sections, existing };
    }

    /**
     * What the server says about itself, kept on the server container so the browser can read it.
     *
     * Two settings, one request. The composer offers "↑ to correct what you just said" only where that
     * will work, and whether it will is a *setting of somebody else's server*; a quote is a link that
     * only becomes a quote when it is built on that server's own address. The browser can ask for
     * neither: plugin code is same-origin and this server is not (D4). So both are mirrored, like
     * everything else the browser needs to know about upstream.
     *
     * The third thing written here is **who this account is**, which is not a setting of the server
     * but is the same kind of fact: the browser has to know whose messages are its own in order to
     * offer the correction at all, and a token account has no username in its config to read it from.
     *
     * Written only when something has changed, for the reason `read` gives: an update writes a
     * revision and wakes every browser watching this tree, and this runs on every pass.
     */
    private async syncSettings(
        source: ChatSource,
        serverId: string,
        asked: string | undefined,
        askedId?: string
    ): Promise<void> {
        let settings: Awaited<ReturnType<ChatSource["serverSettings"]>>;
        try {
            settings = await source.serverSettings();
        } catch {
            // A pass that mirrored a hundred messages must not fail over a settings lookup.
            return;
        }
        // The slash commands this account can run (ADR 0231), for the composer and the agent. A list
        // that could not be read keeps the last one rather than emptying the menu for a pass.
        const commands = await source.commands?.().catch(() => undefined);
        const server = await this.deps.client.getContainer(serverId);
        const config = configOf(server);
        const self = asked ?? config.selfUsername;
        const selfId = askedId ?? config.selfUserId;
        const current = (config.editing ?? {}) as { allowed?: unknown; minutes?: unknown };
        const unchanged =
            current.allowed === settings.editing.allowed &&
            current.minutes === settings.editing.minutes &&
            config.siteUrl === settings.siteUrl &&
            config.selfUsername === self &&
            config.selfUserId === selfId &&
            // Compared structurally, for the reason `same` gives: `uploads` is built here as
            // `{ allow, deny }` and stored by Postgres as `{ deny, allow }`, so comparing the two as
            // text was false on every pass — and this container is one this service also *listens*
            // to, which turned the write that followed into a mirror triggering itself forever.
            same(config.uploads, settings.uploads) &&
            (commands === undefined || same(config.commands, commands));
        if (unchanged) {
            return;
        }
        await this.deps.client.updateContainer(serverId, {
            config: {
                ...config,
                editing: settings.editing,
                siteUrl: settings.siteUrl,
                ...(self ? { selfUsername: self } : {}),
                // Which messages are this account's by the id RocketChat never changes: a handle
                // goes stale the day the account is renamed, and with it every Edit (`isMine`).
                ...(selfId ? { selfUserId: selfId } : {}),
                // What this server will take as an attachment, so the composer negotiates an export
                // it can actually upload rather than one `rooms.media` answers 400 to.
                uploads: settings.uploads,
                ...(commands !== undefined ? { commands } : {})
            }
        });
    }

    /**
     * A section container, created the first time a room needs it.
     *
     * Lazily, rather than three folders on every server: a personal account with no discussions in it
     * should not have a permanently empty "Discussions" row in the tree, and a section that appears
     * when its first room does is the same rule RocketChat's own sidebar follows.
     */
    private async ensureSection(
        serverId: string,
        group: RoomGroup,
        sections: Map<RoomGroup, Container>
    ): Promise<Container> {
        const existing = sections.get(group);
        if (existing) {
            return existing;
        }
        const created = await this.deps.client.createContainer({
            type: "rocketchat-group",
            parentId: serverId,
            title: SECTIONS[group].title,
            icon: SECTIONS[group].icon,
            config: { group }
        });
        sections.set(group, created);
        return created;
    }

    /**
     * The container for one room: created, or moved and renamed to match what the server now says.
     *
     * The move is what carries a tree mirrored before sections existed across to the new shape, and it
     * is also what happens when a channel becomes a discussion. Both are the same operation, so
     * neither needs a migration of its own.
     */
    private async ensureRoom(room: ChatRoom, section: Container, existing: Container | undefined): Promise<Container> {
        const config = roomConfig(room);
        const dates = roomDates(room);
        if (!existing) {
            return this.deps.client.createContainer({
                type: "rocketchat-channel",
                parentId: section.id,
                title: room.name,
                icon: iconOf(room),
                config,
                ...dates
            });
        }

        if (existing.parentId !== section.id) {
            await this.deps.client.moveContainer(existing.id, { parentId: section.id });
        }
        // Forward only, as a realtime hint is (`applyHints`). A listing can be older than a message
        // the socket has already delivered, and one whose `rooms.get` failed falls back to the date
        // this account *joined* each room — either way, writing it would pull a room down the rail
        // past rooms that have said nothing since, and it would stay there until it spoke again.
        const heldAt = configOf(existing).lastAt;
        if (typeof heldAt === "string" && room.lastAt && room.lastAt < heldAt) {
            delete (config as { lastAt?: string }).lastAt;
            delete (config as { lastText?: string }).lastText;
            delete (config as { lastBy?: string }).lastBy;
            delete (dates as { sourceUpdatedAt?: string }).sourceUpdatedAt;
        }
        const merged = { ...configOf(existing), ...config };
        const moved = datesMoved(existing, dates);
        if (
            existing.title !== room.name ||
            existing.icon !== iconOf(room) ||
            !same(configOf(existing), merged) ||
            moved
        ) {
            // `lastSync` lives in the same object and must survive this, which is why the update
            // merges rather than replaces.
            return this.deps.client.updateContainer(existing.id, {
                title: room.name,
                icon: iconOf(room),
                config: merged,
                ...dates
            });
        }
        return existing;
    }

    /**
     * One room's new and changed messages — and **nothing at all** for a room nobody has opened.
     *
     * `lastSync` is the mark, and its absence is the answer to "how much of this account should adding
     * it read": none of it. A company's RocketChat is years of conversation across a hundred rooms, and
     * a mirror that pulled a window of every one of them on connect would spend minutes and megabytes
     * on messages nobody asked to see. Opening a room is the request, and it arrives as the `history`
     * action; from then on this keeps that room up to date.
     */
    private async syncRoom(
        source: ChatSource,
        room: ChatRoom,
        container: Container,
        recent: number,
        speakers: Set<string>,
        server: Container
    ): Promise<void> {
        const mark = textAt(container, "lastSync");
        if (!mark) {
            return;
        }
        // A room too far behind for one answer comes a page at a time (`ChatHistory.more`), each written
        // and marked before the next is asked for. A few per turn, so that one room's backlog does not
        // hold every other room's news; the rest is the next pass's.
        let at = mark;
        let held = container;
        for (let page = 0; page < CATCH_UP_PAGES; page += 1) {
            const history = await source.fetchSince(room, recent, at);
            if (!(await this.writeRoom(source, room, held, history, at, speakers, server))) {
                return;
            }
            if (history.mark && history.mark !== at) {
                held = await this.deps.client.updateContainer(held.id, {
                    config: { ...configOf(held), lastSync: history.mark }
                });
                at = history.mark;
            }
            if (!history.more) {
                // Only a room that has caught up counts as read: one still behind is read next pass.
                this.lastRead.set(container.id, { lastAt: room.lastAt, at: Date.now() });
                return;
            }
        }
    }

    /**
     * New and changed messages written into a room, and deleted ones taken out — however they were
     * learnt: a read of the room ({@link syncRoom}) or the realtime socket ({@link applyMessages}).
     * One writer for both, which is what lets the socket's messages be stored at all (ADR 0069).
     *
     * `mark` is the room's `lastSync`, which decides what is news. Returns early, leaving the rest
     * unwritten, at the first message that cannot be stored — so a read's mark is not moved over it.
     */
    private async writeRoom(
        source: ChatSource,
        room: ChatRoom,
        container: Container,
        history: { messages: ChatMessage[]; deletedIds: string[] },
        mark: string,
        speakers: Set<string>,
        server: Container
    ): Promise<boolean> {
        const stored = await this.storedForWrite(container.id, history);
        const start = windowStart(stored);
        // Who this account is, so that what it did itself is stored but never announced: a message
        // you wrote is not news to you, whichever client you wrote it from. Free here — `fetchSince`
        // has just made the login `whoami` reads. Unknown means nothing is held back.
        const self = await source.whoami().catch(() => undefined);

        // Everybody this read had to look at, not only who spoke in this pass. The people folder is the
        // account's address book (§7.9), and nobody leaves it: someone who spoke long ago already has
        // a person there, and a full pass refreshes everybody in it (`syncPeople`).
        for (const message of stored.values()) {
            const username = textAt(message, "username");
            if (username) {
                speakers.add(username);
            }
        }

        for (const message of history.messages) {
            // Join and leave notices are the server talking about itself. They are not what anybody
            // came to read, and mirroring them fills a room's history with "user joined".
            if (message.system) {
                continue;
            }
            try {
                if (message.username) {
                    speakers.add(message.username);
                }
                const existing = stored.get(message.id);
                if (existing) {
                    // One of the uploads a written message absorbed: it has no row of its own to update.
                    if (textAt(existing, "messageId") === message.id) {
                        await this.updateMessage(existing, message, stored, room, server, source, self);
                    }
                } else if (before(message, start)) {
                    // Older than anything this room holds: an old message whose `_updatedAt` moved —
                    // somebody renamed, and RocketChat rewrote their name on everything they ever said.
                    // Written now it would be appended, and the transcript would draw it as the newest
                    // message in the room. The window is not backfilled into (ADR 0069).
                    continue;
                } else {
                    /*
                     * Announced here rather than inside `storeMessage`, because the *other* caller of
                     * it is the backfill: pages of older history walked backwards. Those messages are
                     * a record of what was said, not something that has just happened, and firing a
                     * trigger for them would run somebody's workflow over a year of a room the first
                     * time it was mirrored.
                     */
                    const message_ = await this.storeMessage(source, container, message, stored, fileSafety(server));
                    if ((!self || message.username !== self) && isNews(message, mark)) {
                        await this.announce(message_, message, room, server);
                    }
                }
            } catch (error) {
                // Stop at the first failure rather than skipping past it: the mark must not advance
                // over a message that is not here, or it never will be.
                this.deps.logger.warn(`could not store message ${message.id}`, error);
                return false;
            }
        }

        await this.dropDeleted(history.deletedIds, stored);
        return true;
    }

    /**
     * The rows of a room that a {@link writeRoom} of `history` needs, by upstream id: from its oldest
     * written message on plus the deleted ids, the whole room when a new message quotes one outside
     * that, and none at all when there is nothing to write or delete.
     */
    private async storedForWrite(
        roomContainerId: string,
        history: { messages: ChatMessage[]; deletedIds: string[] }
    ): Promise<Map<string, Container>> {
        const written = history.messages.filter((message) => !message.system);
        // Nothing to write and nothing to delete needs nothing from the room; the mark still moves below.
        const stored =
            written.length === 0 && history.deletedIds.length === 0
                ? new Map<string, Container>()
                : await this.storedMessages(roomContainerId, {
                      // `history.messages` is oldest first (`toHistory`).
                      ...(written[0] && { since: written[0].at }),
                      ids: history.deletedIds
                  });
        // A new message quoting one further back than that is worth the rest of the room, once: the
        // quote becomes an embed of it. Not for a message already here — its reactions would pay for
        // a quote of another room, which is never found, every time.
        const unresolved = written
            .filter((message) => !stored.has(message.id))
            .flatMap((message) => quotedIds(message.markdown))
            .filter((id) => !stored.has(id));
        if (unresolved.length > 0) {
            for (const [id, child] of await this.storedMessages(roomContainerId)) {
                stored.set(id, child);
            }
        }
        return stored;
    }

    /** Deletes the rows this room holds for messages deleted upstream; a refused delete is let go. */
    private async dropDeleted(deletedIds: string[], stored: Map<string, Container>): Promise<void> {
        for (const deletedId of deletedIds) {
            const gone = stored.get(deletedId);
            if (gone) {
                // Deleted upstream, deleted here. A mirror that kept it would be the only copy of a
                // message somebody has taken back, which is not a record — it is a leak.
                await this.deps.client.deleteContainer(gone.id).catch(() => undefined);
            }
        }
    }

    /**
     * Whether a pass should ask a room what has changed in it.
     *
     * Not when the listing says its last message is the one it was the last time this service read it,
     * and that was recently. That is most rooms on most passes, and asking each of them anyway was a
     * `chat.syncMessages` per opened room per pass against a limit of ten a minute. A room nobody has
     * opened is not read here at all; see {@link queueFirstPages}.
     */
    private worthReading(room: ChatRoom, container: Container): boolean {
        if (!textAt(container, "lastSync")) {
            return false;
        }
        const last = this.lastRead.get(container.id);
        return !last || last.lastAt !== room.lastAt || Date.now() - last.at >= rereadQuietRoomMs;
    }

    /**
     * The newest page of every room that has none yet, fetched behind the pass (§7.7, ADR 0069).
     *
     * One room after another, and each room's writing is a `later` turn of its own, so a reader opening
     * a room or a message arriving waits for one room's page and not for forty. Newest room first,
     * because that is the order a person looks at them in. A room somebody opened in the meantime
     * already has its page, and is left alone: fetching "the first page" of a room with a cursor would
     * fetch an older one.
     */
    private queueFirstPages(serverId: string, rooms: Container[]): void {
        const waiting = rooms
            .filter((room) => !textAt(room, "lastSync") && !this.queued.has(room.id))
            .sort((left, right) => (textAt(right, "lastAt") ?? "").localeCompare(textAt(left, "lastAt") ?? ""));
        for (const room of waiting) {
            this.queued.add(room.id);
            void this.inLine(this.firstPageLine, serverId, () =>
                this.runImport(serverId, room.id, { depth: "window" }, { lane: "later", unopenedOnly: true })
            )
                .catch((error: unknown) => {
                    this.deps.logger.warn(`could not fetch the first page of ${room.title}`, error);
                })
                .finally(() => this.queued.delete(room.id));
        }
    }

    /** Resolves once nothing is queued or lined up for this server — including work added while waiting. */
    async idle(serverId: string): Promise<void> {
        for (;;) {
            const lines = [this.firstPageLine.get(serverId), this.peopleLine.get(serverId)];
            const queue = this.queues.get(serverId);
            await Promise.all([
                ...lines,
                queue && (queue.busy || queue.now.length > 0 || queue.later.length > 0)
                    ? new Promise<void>((resolve) => queue.drained.push(resolve))
                    : undefined
            ]);
            const settled =
                this.firstPageLine.get(serverId) === lines[0] &&
                this.peopleLine.get(serverId) === lines[1] &&
                !queue?.busy &&
                !queue?.now.length &&
                !queue?.later.length;
            if (settled) {
                return;
            }
        }
    }

    /**
     * The messages this room already holds, by upstream id — including the ids a message sent from
     * Note absorbed (`alsoMessageIds`), so the uploads behind one written message are not mirrored a
     * second time as messages of their own.
     *
     * **Only as far back as the question needs.** This used to page through the whole room, 200
     * containers a request, before every read — every incoming message, every reaction, and the
     * read-back after every send. A room of 8,000 messages was forty requests to learn that one new
     * message was new, twice per send, because the socket's read and the send's read-back queue behind
     * each other. That was most of the seconds between Send and the message being filed.
     *
     * A room's children are in the order the messages were said (ADR 0069), so the listing runs newest
     * first and stops once it has passed `since`, the oldest message the caller is about to write,
     * plus one more page for anything stored slightly out of order. `ids` must all be found before it
     * stops — a deletion carries no date, and a quote can point anywhere in the room — and with
     * neither the whole room is read, as before.
     */
    private async storedMessages(
        roomContainerId: string,
        need: { since?: string; ids?: Iterable<string> } = {}
    ): Promise<Map<string, Container>> {
        const stored = new Map<string, Container>();
        const missing = new Set(need.ids ?? []);
        const since = need.since === undefined ? undefined : Date.parse(need.since);
        const bounded = (since !== undefined && !Number.isNaN(since)) || missing.size > 0;
        let passed = false;
        let after: string | undefined;
        do {
            const page = await this.deps.client.listChildren(roomContainerId, { dir: "desc", limit: 200, after });
            let reachedSince = false;
            for (const child of page.items) {
                const id = textAt(child, "messageId");
                if (id) {
                    stored.set(id, child);
                    missing.delete(id);
                }
                for (const also of absorbedIds(child)) {
                    stored.set(also, child);
                    missing.delete(also);
                }
                const at = Date.parse(textAt(child, "at") ?? "");
                if (since !== undefined && at < since) {
                    reachedSince = true;
                }
            }
            if (bounded && missing.size === 0) {
                if (since === undefined || Number.isNaN(since) || passed) {
                    break;
                }
                // One page past the first message older than `since`, then stop.
                passed = reachedSince;
            }
            after = page.nextCursor ?? undefined;
        } while (after);
        return stored;
    }

    /**
     * Everything this room is going to hold, fetched and then written in the order it was said
     * (ADR 0069).
     *
     * **Three phases, and the order of them is the decision.** The messages are collected first, then
     * what is stored is discarded, then the collection is written oldest-first. Writing last is what
     * makes a room's tree order its chronological order: a container is appended after its siblings
     * and cannot be given a position, so the only way for the tree to come out in time order is for
     * the writes to go in in time order.
     *
     * That is also why there is no "one more page" any more. Paging backwards into a room that
     * already holds newer messages is precisely the operation that put nine years of history *after*
     * two months of it, and left everything said since the mirror was set up beyond the reader's
     * reach. Reaching further back is this, with a bigger window.
     *
     * Collecting before discarding is what keeps a cancelled fetch harmless: nothing is dropped until
     * there is something to put in its place.
     *
     * **Only the writing holds the queue** (ADR 0069). The collecting is requests to RocketChat and
     * nothing else, and a whole room's history is minutes of them; holding the queue for all of it held
     * every other room's incoming messages for as long. A room read while its own pages were being
     * fetched is caught up inside the writing turn, before anything is discarded.
     */
    async importRoom(
        serverId: string,
        roomContainerId: string,
        options: ImportOptions = { depth: "window" }
    ): Promise<ImportReport> {
        return this.runImport(serverId, roomContainerId, options, { lane: "now" });
    }

    private async runImport(
        serverId: string,
        roomContainerId: string,
        options: ImportOptions,
        how: { lane: Lane; unopenedOnly?: boolean }
    ): Promise<ImportReport> {
        doing(`importing room ${roomContainerId} (${options.depth})`);
        const skipped = { added: 0, reachedStart: false, cancelled: false };
        const target = await this.importTarget(serverId, roomContainerId, how.unopenedOnly);
        if (!target) {
            return skipped;
        }
        const { settings, container, room } = target;

        const source = this.connect(settings);
        const speakers = new Set<string>();
        // Taken before the pages are, for the same reason as the mark below: what the socket writes
        // into the room while they are fetched is not in them.
        const arrivedBefore = this.arrivals.get(roomContainerId) ?? 0;
        try {
            const collected = await this.collect(source, room, settings, options);
            if (collected.cancelled) {
                // Nothing has been discarded yet, so the room is exactly as it was.
                return { added: 0, reachedStart: false, cancelled: true };
            }
            const report = await this.serialize(
                serverId,
                async () => {
                    const current = await this.deps.client.getContainer(roomContainerId);
                    if (how.unopenedOnly && textAt(current, "lastSync")) {
                        return undefined;
                    }
                    return this.writeImport(source, current, room, settings, options, collected, {
                        markBefore: textAt(container, "lastSync"),
                        arrivedBefore,
                        speakers
                    });
                },
                how.lane
            );
            if (!report) {
                return skipped;
            }
            await this.meetSpeakers(serverId, speakers, { onlyNew: true });
            this.deps.logger.info(
                `imported ${report.added} messages into ${room.name}` +
                    (report.reachedStart ? ", back to the start of the room" : "")
            );
            return report;
        } finally {
            await source.close();
        }
    }

    /**
     * The account settings and the room an import is for, read in that order. Undefined for an
     * `unopenedOnly` import of a room that is gone or already opened; throws for any other import of a
     * room that is gone, and for a room with no upstream id.
     */
    private async importTarget(
        serverId: string,
        roomContainerId: string,
        unopenedOnly: boolean | undefined
    ): Promise<{ settings: ChatAccountSettings; container: Container; room: ChatRoom } | undefined> {
        const server = await this.deps.client.getContainer(serverId);
        const secrets = await this.deps.client.getSecrets(serverId);
        const settings = readSettings(configOf(server), secrets);
        const container = await this.deps.client.getContainer(roomContainerId).catch(() => undefined);
        if (unopenedOnly && (!container || textAt(container, "lastSync"))) {
            return undefined;
        }
        if (!container) {
            throw new Error("That room is no longer here");
        }
        const room = roomOf(container);
        if (!room.id) {
            throw new Error("That room has no upstream id");
        }
        return { settings, container, room };
    }

    /** The writing half of an import: one turn of the queue, from the discard to the new mark. */
    private async writeImport(
        source: ChatSource,
        container: Container,
        room: ChatRoom,
        settings: ChatAccountSettings,
        options: ImportOptions,
        collected: { messages: Map<string, ChatMessage>; reachedStart: boolean; mark: string },
        context: { markBefore: string | undefined; arrivedBefore: number; speakers: Set<string> }
    ): Promise<ImportReport> {
        const { messages, reachedStart } = collected;
        const speakers = context.speakers;
        let mark = collected.mark;
        if (
            textAt(container, "lastSync") !== context.markBefore ||
            (this.arrivals.get(container.id) ?? 0) !== context.arrivedBefore
        ) {
            // The room was read, or written into from the socket, while its pages were being fetched,
            // so it holds messages the collection may not: whatever arrived after the newest page. They
            // are about to be discarded, so they are asked for again and written with the rest. The
            // socket's writes need saying separately because they leave the mark alone (ADR 0069).
            mark = (await this.foldSince(source, room, settings.recent, messages, mark || context.markBefore)) || mark;
        }

        // Messages sent from Note hold what was written and the containers embedded in it, and
        // the discard below would take both (ADR 0025). Their children wait in a holder.
        const written = await this.setAsideWritten(container);
        await this.deps.client.discardChildren(container.id, [messageType]);

        /*
         * **Ascending, and this sort is the fix.** `toHistory` already answers each page oldest
         * first, but a full import is many pages walked backwards, so the concatenation is not
         * ordered until this puts it in order.
         */
        const ordered = [...messages.values()].sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
        const stored = new Map<string, Container>();
        let added = 0;
        options.progress?.({ phase: "writing", read: messages.size, written: 0, total: ordered.length });
        for (const message of ordered) {
            if (message.username) {
                speakers.add(message.username);
            }
            if (written.absorbed.has(message.id)) {
                continue;
            }
            try {
                await this.storeImported(source, container, message, stored, settings, written.byId.get(message.id));
                added += 1;
                options.progress?.({
                    phase: "writing",
                    read: messages.size,
                    written: added,
                    total: ordered.length
                });
            } catch (error) {
                // One message refusing must not cost the rest of the room: the discard has already
                // happened, so stopping here would leave less behind than carrying on does.
                this.deps.logger.warn(`could not store message ${message.id} while importing ${room.name}`, error);
            }
        }
        await this.releaseAside(written.holder, container);

        await this.markImported(container, reachedStart, options.depth, mark);

        return { added, reachedStart, cancelled: false };
    }

    /**
     * One message of an import, stored into the room — and, for one sent from Note (`kept`), what it
     * held put back under it.
     */
    private async storeImported(
        source: ChatSource,
        container: Container,
        message: ChatMessage,
        stored: Map<string, Container>,
        settings: ChatAccountSettings,
        kept: WrittenMessage | undefined
    ): Promise<void> {
        const stored_ = await this.storeMessage(
            source,
            container,
            message,
            stored,
            settings.trustFiles ? "safe" : "unsafe",
            {},
            kept
        );
        if (kept) {
            await this.putBackWritten(stored_, kept);
        }
    }

    /**
     * What happened in a room since `since`, folded into an import's collected `messages`: new and
     * changed ones set (system messages left out), deleted ones taken away. Answers the read's mark.
     */
    private async foldSince(
        source: ChatSource,
        room: ChatRoom,
        recent: number,
        messages: Map<string, ChatMessage>,
        since: string | undefined
    ): Promise<string> {
        const read = await source.fetchSince(room, recent, since);
        for (const message of read.messages) {
            if (!message.system) {
                messages.set(message.id, message);
            }
        }
        for (const id of read.deletedIds) {
            messages.delete(id);
        }
        return read.mark;
    }

    /**
     * The end of an import, on the room's config: whether it reached the start, when and how deep it
     * went, the old backfill cursor gone, and `lastSync` at `mark` (now, for an empty room).
     */
    private async markImported(
        container: Container,
        reachedStart: boolean,
        depth: ImportDepth,
        mark: string
    ): Promise<void> {
        const config = configOf(container);
        const patch: Record<string, unknown> = {
            ...config,
            reachedStart,
            importedAt: new Date().toISOString(),
            importedDepth: depth,
            // The cursor the old backfill kept. Nothing reads it any more and a stale one would
            // read as "this room has been paged back to 2019", so it goes with the mechanism.
            oldestSeen: undefined,
            // Everything up to `mark` is in hand, so the next pass asks only what has happened
            // since. An empty room gets *now*: there is nothing behind it to ask about.
            lastSync: mark || new Date().toISOString()
        };
        await this.deps.client.updateContainer(container.id, { config: patch });
    }

    /**
     * The fetching half: pages walked backwards from the newest, into one set keyed by message id.
     *
     * A set rather than a list because the pages overlap at their seams often enough to matter, and
     * because the whole point of the phase is to know what the room holds before any of it is written.
     *
     * Stops on four things: the window is full, the room's beginning, a cancellation, and a page that
     * did not move the cursor. The last is the one that matters — a page whose messages are all join
     * notices teaches this nothing older, and asking again would ask for exactly the same window.
     */
    private async collect(
        source: ChatSource,
        room: ChatRoom,
        settings: ChatAccountSettings,
        options: ImportOptions
    ): Promise<{ messages: Map<string, ChatMessage>; reachedStart: boolean; cancelled: boolean; mark: string }> {
        const messages = new Map<string, ChatMessage>();
        const pages = options.depth === "full" ? MAX_PAGES : 1;
        let cursor: string | undefined;
        let reachedStart = false;
        let mark = "";

        for (let page = 0; page < pages; page += 1) {
            if (options.job?.cancelled) {
                return { messages, reachedStart: false, cancelled: true, mark };
            }
            if (page > 0) {
                await options.job?.pace();
            }
            const history = cursor
                ? await source.fetchBefore(room, settings.recent, cursor)
                : await source.fetchSince(room, settings.recent, undefined);

            for (const message of history.messages) {
                // A join notice is not what somebody came to read, and mirroring them fills a room's
                // history with "user joined".
                if (!message.system) {
                    messages.set(message.id, message);
                }
            }
            // The newest page is the one that says how current this room now is; the pages behind it
            // are older by construction and would only move the mark backwards.
            mark = mark || history.mark;
            options.job?.progress(history.messages.length);
            options.progress?.({ phase: "reading", read: messages.size, written: 0, total: 0 });

            if (history.messages.length < settings.recent) {
                reachedStart = true;
                break;
            }
            const oldest = history.messages
                .map((message) => message.at)
                .filter((at) => at.length > 0)
                .sort()[0];
            if (!oldest || oldest === cursor) {
                break;
            }
            cursor = oldest;
        }

        return { messages, reachedStart, cancelled: false, mark };
    }

    /**
     * One message, fetched and filed because somebody clicked it in a search (ADR 0062).
     *
     * The counterpart of {@link importRoom} for a message that is nowhere near the window anybody has
     * paged to: an upstream search reaches the whole room, so what it finds is usually older than
     * everything mirrored, and clicking a result cannot mean "page backwards until you reach 2019".
     *
     * Through the same queue and the same writer as every other message, so what lands is threaded,
     * quoted and attached exactly as a mirrored one is. Idempotent: a message that is already here
     * resolves to the container that already exists.
     *
     * Undefined when the server no longer has it, or when this account is not in that room — both of
     * which the platform turns into "no longer available on the server it came from".
     */
    async storeOne(serverId: string, roomId: string, messageId: string): Promise<string | undefined> {
        return this.serialize(serverId, () => this.fetchAndStore(serverId, roomId, messageId));
    }

    private async fetchAndStore(serverId: string, roomId: string, messageId: string): Promise<string | undefined> {
        const server = await this.deps.client.getContainer(serverId);
        const secrets = await this.deps.client.getSecrets(serverId);
        const settings = readSettings(configOf(server), secrets);
        const source = this.connect(settings);
        try {
            const { room, sections } = await this.findRoom(serverId, roomId);
            let container = room;
            if (!container) {
                // A room this account is in that no listing pass has reached yet. Creating it here is
                // the same operation the pass would do, and skipping it would mean a hit that can be
                // found and never opened.
                const listed = (await source.listRooms()).find((candidate) => candidate.id === roomId);
                if (!listed) {
                    return undefined;
                }
                const section = await this.ensureSection(serverId, groupOf(listed), sections);
                container = await this.ensureRoom(listed, section, undefined);
            }

            const stored = await this.storedMessages(container.id, { ids: [messageId] });
            const already = stored.get(messageId);
            if (already) {
                return already.id;
            }
            const message = await source.fetchMessage(messageId);
            if (!message) {
                return undefined;
            }
            const created = await this.storeMessage(
                source,
                container,
                message,
                stored,
                settings.trustFiles ? "safe" : "unsafe",
                { viaSearch: true }
            );
            return created.id;
        } finally {
            await source.close();
        }
    }

    /**
     * The container for one upstream room, plus the sections, in one walk of the tree.
     *
     * Both, because the caller needs the second only when the first is missing, and finding out costs
     * the same walk either way.
     */
    private async findRoom(
        serverId: string,
        roomId: string
    ): Promise<{ room?: Container; sections: Map<RoomGroup, Container> }> {
        const sections = new Map<RoomGroup, Container>();
        let room: Container | undefined;
        for await (const child of this.deps.client.iterateChildren(serverId)) {
            if (child.type === "rocketchat-group") {
                const group = textAt(child, "group");
                if (group) {
                    sections.set(group as RoomGroup, child);
                }
                for await (const candidate of this.deps.client.iterateChildren(child.id)) {
                    if (textAt(candidate, "channelId") === roomId) {
                        room = candidate;
                    }
                }
                continue;
            }
            // The older shape: rooms directly under the server, which a pass moves down.
            if (textAt(child, "channelId") === roomId) {
                room = child;
            }
        }
        return { ...(room && { room }), sections };
    }

    /**
     * A message that is already here and has changed upstream: an edit, or somebody reacting to it.
     *
     * One-way and last-write-wins, silently, which is the rule for every mirror in this product
     * (D3): what RocketChat says is what this shows, and there is no version of this that asks.
     */
    private async updateMessage(
        container: Container,
        message: ChatMessage,
        stored: Map<string, Container>,
        channel: ChatRoom,
        server: Container,
        source: ChatSource,
        self: string | undefined
    ): Promise<void> {
        message = withQuotedFile(message, stored);
        const held = configOf(container) as Partial<ChatMessageConfig>;
        const { keeps, config } = storedConfig(message, held);
        // Read **before** the container is updated: the trigger is a diff, and the old side of it is
        // whatever this mirror last stored. A moment later it is the new side.
        const arrived = newReactions(configOf(container).reactions, message.reactions);
        const dates = sourceDates(message);
        // A forward stored before this mirror read quotes was a bare link titled with its URL. Its
        // title moving is the sign, and the body and the file it carried are written as they would
        // be today.
        const reread = !keeps && Boolean(message.quotes?.length) && container.title !== titleOf(message);
        // An app rewriting its message — a poll counting a vote — changes what the body says through
        // the blocks, and RocketChat does not always call that an edit (ADR 0230).
        const redrawn = !same(held.blocks ?? null, config.blocks ?? null);
        if ((message.editedAt || reread || redrawn) && !keeps) {
            // Only for an edit: rewriting the body of every message whose reactions moved would burn
            // a CRDT update per reaction, and produce a document history of edits nobody made. Before
            // the config, because the config change is what an open conversation hears, and it should
            // find the new words already written when it reads them.
            await this.deps.client.writeContent(container.id, this.bodyOf(message, stored), "replace");
        }
        if (
            !same(configOf(container), config) ||
            container.title !== titleOf(message) ||
            datesMoved(container, dates)
        ) {
            await this.deps.client.updateContainer(container.id, {
                title: titleOf(message),
                config: config as unknown as Record<string, unknown>,
                // An edit upstream is the one thing that moves a message's own "last changed", and a
                // message this mirror has held since before there were columns for it gets its sent
                // date written the first time a pass looks at it again (ADR 0184).
                ...dates
            });
        }
        if (reread && message.file && held.hasFile !== true) {
            await this.attachFile(source, container, message, fileSafety(server));
        }
        // RocketChat reads a link a moment after the message is saved, so a GIF pasted as a URL first
        // arrives as words and then, on the update, as a picture. Only what is not filed yet is fetched.
        if (!keeps && config.pictures?.length && !same(held.pictures ?? null, config.pictures)) {
            await this.attachPictures(source, container, message, fileSafety(server), true);
        }
        await this.announceReactions(arrived, self, container, message, channel, server);
    }

    /** {@link announceReaction} for each reaction that arrived, except this account's own. */
    private async announceReactions(
        arrived: ReturnType<typeof newReactions>,
        self: string | undefined,
        container: Container,
        message: ChatMessage,
        channel: ChatRoom,
        server: Container
    ): Promise<void> {
        for (const reaction of arrived) {
            // Your own reaction is no more news than your own message.
            if (self && reaction.username === self) {
                continue;
            }
            await this.announceReaction(container, message, reaction, channel, server);
        }
    }

    /**
     * Tells the platform somebody reacted, so that workflows watching for one run (§8.2, ADR 0037).
     *
     * One event per **person per emoji**, because that is what a person did: three people putting 📌
     * on the same message is three things happening, and a workflow that files it wants to know which
     * of them asked. The `dedupeKey` carries the same triple, so a mirror re-reading its window — which
     * it does on every reconnect — reports each of them exactly once.
     */
    private async announceReaction(
        container: Container,
        message: ChatMessage,
        reaction: { emoji: string; username: string },
        channel: ChatRoom,
        server: Container
    ): Promise<void> {
        try {
            await this.deps.client.fireTrigger({
                triggerId: "rocketchat.reaction",
                userId: server.ownerId,
                containerId: container.id,
                payload: {
                    channel: channel.name,
                    emoji: reaction.emoji,
                    // The character, for a notification to show. `emoji` stays the shortcode, because
                    // that is what a trigger's filter has always been told to match ("such as
                    // :pushpin:"). A server's own uploaded emoji has no character, and is its name.
                    char: emojiFor(reaction.emoji)?.char ?? reaction.emoji.replace(/^:|:$/g, ""),
                    from: reaction.username,
                    ...(await this.readOut(container, message)),
                    author: message.username ?? "",
                    authorName: message.authorName ?? "",
                    direct: channel.kind === "d",
                    reactedAt: message.updatedAt || new Date().toISOString()
                },
                dedupeKey: `${server.id}:${message.id}:${reaction.emoji}:${reaction.username}`
            });
        } catch (error) {
            this.deps.logger.warn("could not report a reaction to the platform", error);
        }
    }

    /**
     * What a message says, as this platform's markdown.
     *
     * Two translations, and the second is the interesting one: RocketChat's dialect becomes ours
     * (`fromRocketChat`), and a **quote** — which in RocketChat is a link to a message — becomes an
     * embed of the container that message was mirrored into (`../src/quote.ts`). What was a picture of
     * a quotation in one client is a real container here: it opens, it has a backlink, it can be
     * dragged into a page.
     *
     * Only what this room already holds can be resolved, which is what `stored` is. A quote of a
     * message in another room, or of one older than the history that has been fetched, stays the link
     * it arrived as — honest, and still clickable.
     */
    private bodyOf(message: ChatMessage, stored: Map<string, Container>): string {
        let wrote = false;
        const body = embedQuotes(
            fromRocketChat(wordsOf(message)),
            (id) => stored.get(id)?.id,
            (id) => {
                const quote = message.quotes?.find((each) => each.messageId === id);
                if (!quote) {
                    return undefined;
                }
                wrote = true;
                return quoteBlock({
                    author: quote.author,
                    text: fromRocketChat(quote.text),
                    files: quote.files.filter((file) => file.id !== message.file?.id).map((file) => file.name)
                });
            }
        );
        return wrote ? body.replace(/\n{3,}/g, "\n\n").trim() : body;
    }

    /**
     * The messages of a room that were written in Note, read before an import discards the room, with
     * what is embedded in them moved up into the room so the discard does not take it.
     */
    private async setAsideWritten(
        room: Container
    ): Promise<{ byId: Map<string, WrittenMessage>; absorbed: Set<string>; holder: Container | undefined }> {
        const byId = new Map<string, WrittenMessage>();
        const absorbed = new Set<string>();
        let holder: Container | undefined;
        const parked: { inner: string; messageId: string }[] = [];
        for await (const child of this.deps.client.iterateChildren(room.id)) {
            const earlier = asideOf(child);
            if (earlier) {
                // An import that stopped before putting these back.
                holder ??= child;
                for (const [messageId, kept] of Object.entries(earlier)) {
                    if (!byId.has(messageId)) {
                        byId.set(messageId, { ...kept, children: [...kept.children] });
                    }
                }
                continue;
            }
            const config = configOf(child) as Partial<ChatMessageConfig>;
            if (child.type !== messageType || typeof config.written !== "string" || !config.messageId) {
                continue;
            }
            const kept: WrittenMessage = {
                text: config.written,
                ...(typeof config.sent === "string" ? { sent: config.sent } : {}),
                alsoMessageIds: config.alsoMessageIds ?? [],
                children: []
            };
            for await (const inner of this.deps.client.iterateChildren(child.id)) {
                kept.children.push(inner.id);
                parked.push({ inner: inner.id, messageId: config.messageId });
            }
            byId.set(config.messageId, kept);
        }
        if (parked.length > 0) {
            holder = await this.parkWritten(room, holder, byId, parked);
        }
        for (const kept of byId.values()) {
            for (const also of kept.alsoMessageIds) {
                absorbed.add(also);
            }
        }
        return { byId, absorbed, holder };
    }

    /**
     * Moves the `parked` children of messages sent from Note into the room's holder — `holder`, or a
     * new one — after recording on it whose each one is (`byId`). Answers the holder.
     */
    private async parkWritten(
        room: Container,
        holder: Container | undefined,
        byId: Map<string, WrittenMessage>,
        parked: { inner: string; messageId: string }[]
    ): Promise<Container> {
        holder ??= await this.deps.client.createContainer({
            type: "rocketchat-draft",
            parentId: room.id,
            title: "Set aside while importing",
            config: { threadId: "", draft: true, sending: { at: new Date().toISOString(), adoptedAs: asideMark } }
        });
        // The map first, so an import that stops halfway through the moves still knows whose
        // each one is.
        await this.deps.client.updateContainer(holder.id, {
            config: { ...configOf(holder), aside: Object.fromEntries(byId) }
        });
        for (const { inner } of parked) {
            await this.deps.client.moveContainer(inner, { parentId: holder.id });
        }
        return holder;
    }

    /**
     * The holder, once everything has gone back. Kept, with its map, while anything is still in it — a
     * message that could not be stored this time is put right by the next import rather than losing
     * the table that was in it.
     */
    private async releaseAside(holder: Container | undefined, room: Container): Promise<void> {
        if (!holder) {
            return;
        }
        try {
            const left = await this.deps.client.listChildren(holder.id, { limit: 1 });
            if (left.items.length > 0) {
                this.deps.logger.warn(`some of what was written in ${room.title} could not be put back; kept aside`);
                return;
            }
            await this.deps.client.deleteContainer(holder.id);
        } catch (error) {
            this.deps.logger.warn("could not tidy what an import set aside", error);
        }
    }

    /** The other half of {@link setAsideWritten}: the embedded containers go back under their message. */
    private async putBackWritten(message: Container, kept: WrittenMessage): Promise<void> {
        for (const id of kept.children) {
            await this.deps.client.moveContainer(id, { parentId: message.id });
        }
    }

    private async storeMessage(
        source: ChatSource,
        room: Container,
        message: ChatMessage,
        stored: Map<string, Container>,
        safety: BlobSafety,
        extra: Record<string, unknown> = {},
        written?: WrittenMessage
    ): Promise<Container> {
        message = withQuotedFile(message, stored);
        const config: ChatMessageConfig = written
            ? {
                  ...writtenConfig(messageConfig(message)),
                  hasFile: false,
                  hasText: saysSomething(written.text),
                  written: written.text,
                  ...(written.sent !== undefined ? { sent: written.sent } : {}),
                  ...(written.alsoMessageIds.length > 0 ? { alsoMessageIds: written.alsoMessageIds } : {})
              }
            : messageConfig(message);
        const container = await this.deps.client.createContainer({
            type: messageType,
            parentId: room.id,
            title: titleOf(message),
            config: { ...(config as unknown as Record<string, unknown>), ...extra },
            // When it was said, and when it was corrected — the dates every reader of this container
            // is shown and every date filter compares against (ADR 0184). `at` is in `config` as well
            // because the transcript reads it from a listing it already has; this is the same fact
            // where the platform can sort and filter by it.
            ...sourceDates(message),
            // With the container, not after it (ADR 0069): the change event goes out once the text is
            // in, so an open conversation that reads the new message finds its words rather than an
            // empty body it has to ask about again.
            content: written?.text ?? this.bodyOf(message, stored)
        });
        // Known before the next message is written, so that one can quote it: a question and the
        // answer quoting it arrive together far more often than not.
        stored.set(message.id, container);

        // A written message's attachments were the pictures of its embeds, which it holds itself.
        if (written) {
            return container;
        }
        if (message.file) {
            await this.attachFile(source, container, message, safety);
        }
        await this.attachPictures(source, container, message, safety, false);
        return container;
    }

    /**
     * The pictures a message shows from a URL, fetched once and filed under it like an upload
     * (`../src/lib/pictures.ts` says why the browser does not fetch them itself).
     *
     * `remoteUrl` on the file is what makes this safe to run again: a picture already filed is not
     * asked for a second time, which `existing` checks for a message that may have some. One that
     * cannot be fetched — gone, too heavy, not a picture — is left out and logged; the message keeps
     * its address, which the transcript draws as a link.
     */
    private async attachPictures(
        source: ChatSource,
        container: Container,
        message: ChatMessage,
        safety: BlobSafety,
        existing: boolean
    ): Promise<void> {
        const pictures = message.pictures ?? [];
        if (pictures.length === 0 || !source.fetchPicture) {
            return;
        }
        const filed = new Set<string>();
        if (existing) {
            for await (const child of this.deps.client.iterateChildren(container.id)) {
                const remote = textAt(child, "remoteUrl");
                if (child.type === "file" && remote) {
                    filed.add(remote);
                }
            }
        }
        for (const picture of pictures) {
            if (filed.has(picture.url)) {
                continue;
            }
            try {
                doing(`fetching a picture for message ${message.id} from ${hostOf(picture.url)}`);
                const fetched = await source.fetchPicture(picture.url);
                if (!fetched) {
                    this.deps.logger.warn(`a picture in message ${message.id} could not be kept (${picture.url})`);
                    continue;
                }
                await this.filePicture(container, message, picture, fetched, safety);
                filed.add(picture.url);
            } catch (error) {
                // One picture that will not load is one picture; the message and the rest of the room
                // are worth more than it, and a dead GIF link from last year is the ordinary case.
                this.deps.logger.warn(`could not fetch a picture for message ${message.id}`, error);
            }
        }
    }

    /**
     * One fetched picture filed under its message: the file container (titled by the picture, dated
     * by the message), its blob uploaded with `safety`, then its config naming the blob and the URL.
     */
    private async filePicture(
        container: Container,
        message: ChatMessage,
        picture: ChatPicture,
        fetched: ChatAttachment,
        safety: BlobSafety
    ): Promise<void> {
        const size = sniffImage(fetched.content);
        const file = await this.deps.client.createContainer({
            type: "file",
            parentId: container.id,
            title: picture.title || fetched.filename,
            ...sourceDates(message)
        });
        const blob = await this.deps.client.uploadBlob(file.id, fetched.content, {
            contentType: fetched.contentType,
            safety
        });
        await this.deps.client.updateContainer(file.id, {
            config: {
                blobId: blob.id,
                filename: fetched.filename,
                contentType: fetched.contentType,
                size: fetched.content.byteLength,
                ...(size?.width && size.height ? { width: size.width, height: size.height } : {}),
                remoteUrl: picture.url
            }
        });
    }

    /** The file a message carried, fetched and filed under it. */
    private async attachFile(
        source: ChatSource,
        container: Container,
        message: ChatMessage,
        safety: BlobSafety
    ): Promise<void> {
        if (!message.file) {
            return;
        }
        // §7.7's *especially*: RocketChat's retention deletes uploads, so the copy that matters is
        // this one. A file the server has already dropped simply does not arrive, and the message
        // stays — which is the honest record of what happened.
        const attachment = await source.fetchFile(message.file);
        if (!attachment) {
            this.deps.logger.warn(`${message.file.name} is no longer on the server`);
            return;
        }
        const file = await this.deps.client.createContainer({
            type: "file",
            parentId: container.id,
            title: attachment.filename,
            // A file is as old as the message it arrived in. Without this a folder of mirrored chat
            // sorted by date is in order and every attachment in it is dated the day of the import.
            ...sourceDates(message)
        });
        const blob = await this.deps.client.uploadBlob(file.id, attachment.content, {
            contentType: attachment.contentType,
            safety
        });
        await this.deps.client.updateContainer(file.id, {
            config: {
                blobId: blob.id,
                filename: attachment.filename,
                contentType: attachment.contentType,
                size: attachment.content.byteLength
            }
        });
    }

    /**
     * Tells the platform a message arrived, so that workflows watching a room run (§8.2, ADR 0037).
     *
     * **After the message is fully stored** — body and attachment both — because the first thing a
     * graph does with a message is read it, and a trigger fired earlier would hand a workflow a
     * container that is still empty.
     *
     * Addressed to the **server container's owner**, which is whose account this mirror is. The key
     * is the upstream message id, because a mirror re-reads its window on every reconnect and would
     * otherwise run the same workflows again over messages it has already reported.
     */
    private async announce(
        container: Container,
        message: ChatMessage,
        channel: ChatRoom,
        server: Container
    ): Promise<void> {
        try {
            await this.deps.client.fireTrigger({
                triggerId: "rocketchat.message",
                userId: server.ownerId,
                containerId: container.id,
                payload: {
                    channel: channel.name,
                    from: message.username ?? "",
                    // Both names, because they are different strings and a graph cannot derive
                    // either from the other — see the manifest's `fromName`.
                    fromName: message.authorName ?? "",
                    ...(await this.readOut(container, message)),
                    direct: channel.kind === "d",
                    sentAt: message.at
                },
                dedupeKey: `${server.id}:${message.id}`
            });
        } catch (error) {
            this.deps.logger.warn("could not report a new message to the platform", error);
        }
    }

    /**
     * What a message says, twice over, for a trigger: `text` to be read — a notification shows it as it
     * is — and `markdown` to be written somewhere that renders it.
     *
     * Both from what this mirror holds rather than from RocketChat's `msg`: a message sent from Note
     * carries what was written (`written`, embeds and all), where RocketChat holds a translation with
     * every embed turned into a picture. `text` names the embeds by their titles (`readableText`), and
     * a message that is only a file says which.
     */
    private async readOut(container: Container, message: ChatMessage): Promise<{ text: string; markdown: string }> {
        const markdown = textAt(container, "written") ?? fromRocketChat(wordsOf(message));
        const titles = new Map<string, string>();
        // A handful at most, and one that cannot be read is simply not named.
        for (const embed of findEmbeds(markdown).slice(0, 8)) {
            const id = embed.ref.containerId;
            if (!titles.has(id)) {
                const found = await this.deps.client.getContainer(id).catch(() => undefined);
                titles.set(id, found && !found.deletedAt ? found.title : "");
            }
        }
        const read = readableText(markdown, (id) => titles.get(id));
        const picture = message.pictures?.[0];
        const text =
            read || (message.file ? `sent ${message.file.name}` : picture ? `sent ${pictureLabel(picture)}` : "");
        return { text, markdown };
    }

    /**
     * Profile pictures, mirrored to blobs on the server container.
     *
     * They live there, and not on each message, because a picture belongs to a person rather than to
     * a sentence: one blob per account, referenced by `config.avatars` as `username → blobId`, and
     * the browser resolves it through the platform's own origin like every other image (D4).
     *
     * Fetched once per person and not re-checked. A changed photograph therefore stays stale until
     * somebody deletes the map — which is the cheap end of a trade whose expensive end is one HTTP
     * request per participant per poll, forever, to learn that nothing has changed.
     */
    private async syncAvatars(
        source: ChatSource,
        server: Container,
        speakers: Set<string>
    ): Promise<Record<string, string>> {
        const config = configOf(server);
        const known = (config.avatars as Record<string, string> | undefined) ?? {};
        const wanted = [...speakers].filter((username) => !known[username]);
        if (wanted.length === 0) {
            return known;
        }

        const avatars = { ...known };
        for (const username of wanted) {
            try {
                const picture = await source.fetchAvatar(username);
                if (!picture) {
                    continue;
                }
                const blob = await this.deps.client.uploadBlob(server.id, picture.content, {
                    contentType: picture.contentType,
                    role: `avatar:${username}`,
                    safety: fileSafety(server)
                });
                avatars[username] = blob.id;
            } catch (error) {
                // A face is a nicety; the initials the browser draws instead are not a failure worth
                // stopping a mirror pass for.
                this.deps.logger.warn(`could not mirror ${username}'s avatar`, error);
            }
        }

        if (!same(avatars, known)) {
            // Written only when it changed. This is a container the service also *listens* to, and a
            // pass that writes on every run is a mirror that triggers itself forever — the loop the
            // wiki mirror was caught in.
            await this.deps.client.updateContainer(server.id, { config: { ...config, avatars } });
        }
        return avatars;
    }

    /**
     * The server's custom emoji, mirrored to blobs on the server container like the faces are
     * (`syncAvatars`), and listed in `config.customEmoji` as `name → { id, blobId, aliases, updatedAt }`.
     *
     * RocketChat draws `:partyparrot:` from `/emoji-custom/partyparrot.gif` on its own host, which the
     * browser here may not ask for (`img-src 'self'`); stored as blobs they are same-origin, cached by
     * the desktop and phone copies with the server container they belong to, and drawn offline.
     *
     * Asked once per full pass, and after the first time only for what changed since the newest one
     * held (`updatedSince`), so a server whose emoji did not move costs one small request every fifteen
     * minutes and no write. A picture is downloaded only when its emoji is new or changed.
     */
    private async syncCustomEmoji(source: ChatSource, serverId: string): Promise<void> {
        if (!source.listCustomEmoji || !source.fetchCustomEmoji) {
            return;
        }
        try {
            const server = await this.deps.client.getContainer(serverId);
            const config = configOf(server);
            const known = readCustomEmojiConfig(config.customEmoji);
            const since = typeof config.customEmojiSince === "string" ? config.customEmojiSince : undefined;
            const listed = await source.listCustomEmoji(since);
            doing(`custom emoji: ${listed.update.length} listed${since ? " as changed" : ""}`);
            const next = carriedEmoji(known, since, listed.remove);
            let newest = since ?? "";
            // One that could not be fetched is asked about again next pass: the mark does not pass it.
            let failed = false;
            for (const emoji of listed.update) {
                if (emoji.updatedAt > newest) {
                    newest = emoji.updatedAt;
                }
                // Renamed: the old name is the same id, and must not stay drawable.
                forgetRenamed(next, emoji);
                const unchanged = unchangedEmoji(known[emoji.name], emoji);
                if (unchanged) {
                    next[emoji.name] = unchanged;
                    continue;
                }
                const entry = await this.fetchEmoji(source, server, emoji);
                if (entry) {
                    next[emoji.name] = entry;
                } else {
                    failed = true;
                }
            }
            if (failed) {
                newest = since ?? "";
            }
            if (same(next, known) && (newest || undefined) === since) {
                return;
            }
            // Read again: the faces are written onto this same container a moment earlier in the pass.
            const fresh = await this.deps.client.getContainer(serverId);
            await this.deps.client.updateContainer(serverId, {
                config: {
                    ...configOf(fresh),
                    customEmoji: next,
                    ...(newest ? { customEmojiSince: newest } : { customEmojiSince: undefined })
                }
            });
        } catch (error) {
            // A server without the endpoint, or one that refuses it, has no custom emoji to draw.
            this.deps.logger.warn("could not read the server's custom emoji", error);
        }
    }

    /**
     * One custom emoji's picture, downloaded and stored as a blob on the server container — or nothing
     * when it could not be, which the pass counts as a failure to ask about again.
     */
    private async fetchEmoji(
        source: ChatSource,
        server: Container,
        emoji: Parameters<NonNullable<ChatSource["fetchCustomEmoji"]>>[0]
    ): Promise<CustomEmojiEntry | undefined> {
        try {
            const picture = await source.fetchCustomEmoji!(emoji);
            if (!picture) {
                return undefined;
            }
            const blob = await this.deps.client.uploadBlob(server.id, picture.content, {
                contentType: picture.contentType,
                role: `emoji:${emoji.name}`,
                safety: fileSafety(server)
            });
            return {
                id: emoji.id,
                blobId: blob.id,
                ...(emoji.aliases.length > 0 ? { aliases: emoji.aliases } : {}),
                updatedAt: emoji.updatedAt
            };
        } catch (error) {
            this.deps.logger.warn(`could not mirror the custom emoji :${emoji.name}:`, error);
            return undefined;
        }
    }

    /**
     * The people, as containers (§7.7).
     *
     * A chat is made of rooms *and* of the people in them, and until now only the rooms were things:
     * a person existed as a username on a message and nowhere else, so there was nothing to open,
     * nothing to search, nothing to link a calendar invitation at. One container per person, under a
     * `People` folder on the server, fixes all four at once — and gives the platform its contacts
     * (§7.9), because a chat user carries an address as well as a handle.
     *
     * Only people this account has actually **seen**. `users.list` would be everybody on the server,
     * which is an admin permission this account may not have and a directory nobody asked to mirror.
     *
     * The status is the one field here that changes by the minute, and it is why the write is guarded
     * by `same()` rather than by "is it new": a pass that wrote every user on every poll would be a
     * mirror triggering itself forever, which is the trap `syncAvatars` above is already shaped
     * around.
     */
    private async syncPeople(
        source: ChatSource,
        server: Container,
        speakers: Set<string>,
        avatars: Record<string, string>,
        self: string,
        options: { onlyNew?: boolean } = {}
    ): Promise<void> {
        const wanted = new Set(speakers);
        if (self) {
            wanted.add(self);
        }
        if (wanted.size === 0 && options.onlyNew) {
            return;
        }

        const people = await this.peopleFolder(server.id);
        let folder = people.folder;
        const existing = people.existing;

        // `users.info` is one request per person, so a caller that runs on every incoming message
        // asks only about the ones it has never seen; a scheduled pass asks about everybody, which is
        // what keeps a status from going stale.
        // "New" includes somebody whose face has only just been fetched: a person made before their
        // avatar was known would otherwise carry no picture until a full pass rewrote them.
        // A full pass also asks about everybody already in the folder. It used to reach them through
        // every message of every room, which is a listing no read makes any more (`storedMessages`).
        const asking = whoToAsk(wanted, existing, avatars, options.onlyNew);
        if (asking.length === 0) {
            return;
        }

        let users: ChatUser[];
        try {
            users = await source.fetchUsers(asking);
        } catch (error) {
            // A server that will not answer about its people is still a server whose rooms mirrored.
            this.deps.logger.warn("could not read the people on this server", error);
            return;
        }
        if (users.length === 0) {
            return;
        }

        folder ??= await this.deps.client.createContainer({
            type: "rocketchat-people",
            parentId: server.id,
            title: "People",
            icon: "users",
            config: {}
        });

        for (const user of users) {
            const config = personConfig(user, avatars, server.id, self);
            await this.writePerson(folder.id, user, existing.get(user.username), config);
        }
    }

    /**
     * One user's row in the people folder: created when there is none (`person`), rewritten when its
     * title or config differs from what the server says now, and left alone otherwise.
     */
    private async writePerson(
        folderId: string,
        user: ChatUser,
        person: Container | undefined,
        config: Record<string, unknown>
    ): Promise<void> {
        const title = user.name || user.username;
        if (!person) {
            await this.deps.client.createContainer({
                type: "rocketchat-user",
                parentId: folderId,
                title,
                icon: "user",
                config
            });
            return;
        }
        if (same(configOf(person), config) && person.title === title) {
            return;
        }
        await this.deps.client.updateContainer(person.id, { title, config });
    }

    /** The server's people folder, if it has one, and the people in it by username. */
    private async peopleFolder(serverId: string): Promise<{ folder?: Container; existing: Map<string, Container> }> {
        let folder: Container | undefined;
        const existing = new Map<string, Container>();
        for await (const child of this.deps.client.iterateChildren(serverId)) {
            if (child.type !== "rocketchat-people") {
                continue;
            }
            folder = child;
            for await (const person of this.deps.client.iterateChildren(child.id)) {
                const username = textAt(person, "username");
                if (username) {
                    existing.set(username, person);
                }
            }
        }
        return { folder, existing };
    }
}

/**
 * Whom a people pass asks about: everybody wanted and, on a full pass, everybody already in the
 * folder — or, with `onlyNew`, only those not mirrored yet or whose face has changed.
 */
function whoToAsk(
    wanted: Set<string>,
    existing: Map<string, Container>,
    avatars: Record<string, string>,
    onlyNew: boolean | undefined
): string[] {
    if (!onlyNew) {
        for (const username of existing.keys()) {
            wanted.add(username);
        }
    }
    return onlyNew
        ? [...wanted].filter((username) => {
              const person = existing.get(username);
              return (
                  !person || (avatars[username] !== undefined && textAt(person, "avatarBlobId") !== avatars[username])
              );
          })
        : [...wanted];
}

/** A person container's config, from what the server says about them and the face fetched for them. */
function personConfig(
    user: ChatUser,
    avatars: Record<string, string>,
    serverId: string,
    self: string
): Record<string, unknown> {
    return {
        username: user.username,
        userId: user.id,
        name: user.name,
        status: user.status,
        statusText: user.statusText,
        email: user.email,
        roles: user.roles,
        // The face is a blob on the *server* container, so the browser is told both halves:
        // which blob, and which container to reach it through (D4).
        ...(avatars[user.username] ? { avatarBlobId: avatars[user.username], avatarIn: serverId } : {}),
        self: user.username === self
    };
}

/**
 * The config a mirrored message is stored with, and whether it `keeps` what was written in Note
 * rather than taking RocketChat's words.
 */
function storedConfig(
    message: ChatMessage,
    held: Partial<ChatMessageConfig>
): { keeps: boolean; config: ChatMessageConfig } {
    // A message sent from Note keeps what was written, and says it has no file: the pictures
    // RocketChat was sent are not what this shows (ADR 0025). An edit upstream replaces the words,
    // and with them the claim that these are the words that were written.
    const editedNow = Boolean(message.editedAt) && message.editedAt !== held.editedAt;
    const ours = typeof held.sent === "string" && held.sent.trim() === message.markdown.trim();
    const keeps = typeof held.written === "string" && (!editedNow || ours);
    const config: ChatMessageConfig = keeps
        ? {
              ...writtenConfig(messageConfig(message)),
              hasFile: false,
              hasText: saysSomething(held.written ?? ""),
              written: held.written,
              ...(typeof held.sent === "string" ? { sent: held.sent } : {}),
              ...(held.alsoMessageIds?.length ? { alsoMessageIds: held.alsoMessageIds } : {})
          }
        : messageConfig(message);
    return { keeps, config };
}

/** What a room container's config says about the room, from the server's listing. */
function roomConfig(room: ChatRoom) {
    return {
        channelId: room.id,
        kind: room.kind,
        group: groupOf(room),
        ...(room.parentRoomId ? { parentRoomId: room.parentRoomId } : {}),
        ...(room.topic ? { topic: room.topic } : {}),
        unread: room.unread,
        // What the rail sorts by, and — for a direct message — whose face and how many people it
        // draws (`src/lib/rooms.ts`, `RoomFace.vue`). A realtime hint may have written a newer
        // time since this listing was read; the next listing agrees with it.
        ...(room.lastAt ? { lastAt: room.lastAt } : {}),
        // One line of the newest message, for the two-line row a narrow rail draws. Absent rather
        // than empty where the server keeps no last message, so a row can tell "nothing said yet"
        // from "this server does not say".
        ...(room.lastText ? { lastText: room.lastText } : {}),
        ...(room.lastBy ? { lastBy: room.lastBy } : {}),
        ...(room.kind === "d" && room.members?.length ? { members: room.members } : {}),
        ...(room.kind === "d" && room.peer ? { peer: room.peer } : {}),
        ...(room.memberCount ? { memberCount: room.memberCount } : {})
    };
}

/**
 * The room's own dates, on the platform's columns rather than in the configuration (ADR 0184).
 *
 * A room was made when RocketChat says it was made and last changed when somebody last spoke
 * in it — not when a sync pass happened to list it, which is the same instant for every room
 * an account has. `lastAt` stays in `config` as well, because the rail reads it out of a
 * listing it already has and would otherwise need a second field from every row.
 */
function roomDates(room: ChatRoom) {
    return {
        ...(room.createdAt ? { sourceCreatedAt: room.createdAt } : {}),
        ...(room.lastAt ? { sourceUpdatedAt: room.lastAt } : {})
    };
}

/** The entry already held for an emoji, with the aliases the server lists now — when its picture has not changed. */
function unchangedEmoji(
    held: CustomEmojiEntry | undefined,
    emoji: { id: string; aliases: string[]; updatedAt: string }
): CustomEmojiEntry | undefined {
    if (held && held.id === emoji.id && held.updatedAt === emoji.updatedAt) {
        return {
            id: held.id,
            blobId: held.blobId,
            ...(emoji.aliases.length > 0 ? { aliases: emoji.aliases } : {}),
            updatedAt: held.updatedAt
        };
    }
    return undefined;
}

/**
 * The entries a custom-emoji listing starts from: none for a full listing (no `since`), and for a
 * listing of changes every `known` one whose id it does not list as removed. A new record.
 */
function carriedEmoji(
    known: Record<string, CustomEmojiEntry>,
    since: string | undefined,
    remove: string[]
): Record<string, CustomEmojiEntry> {
    const next: Record<string, CustomEmojiEntry> = since ? { ...known } : {};
    const removed = new Set(remove);
    for (const [name, entry] of Object.entries(next)) {
        if (removed.has(entry.id)) {
            delete next[name];
        }
    }
    return next;
}

/** Drops every name in `next` that is this emoji's id under another name: what a rename leaves behind. */
function forgetRenamed(next: Record<string, CustomEmojiEntry>, emoji: { id: string; name: string }): void {
    for (const [name, entry] of Object.entries(next)) {
        if (entry.id === emoji.id && name !== emoji.name) {
            delete next[name];
        }
    }
}
