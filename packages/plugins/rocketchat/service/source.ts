import { previewText } from "../src/lib/preview.js";
import { blocksText, type UiAnswer, type UiBlock } from "../src/lib/uikit.js";
import type { ChatCommand } from "../src/lib/commands.js";
import { pictureLabel, type ChatPicture } from "../src/lib/pictures.js";

/**
 * What the rest of the RocketChat plugin knows about a chat server.
 *
 * The same shape as mail's `MailProvider`, and for the same reason: everything above this is about
 * containers, and everything below it is about somebody else's API. A fake implementation of this
 * interface is what the mirror is tested against, with no server anywhere.
 */

/** Which of the sidebar's three sections a room belongs in. RocketChat's own client groups the same way. */
export type RoomGroup = "channels" | "direct" | "discussions";

/**
 * How much of a message a room's row keeps. Two lines of a phone's width at the size the preview is
 * drawn, and about four of a wide rail's — past which nothing more is ever read, because the row
 * truncates.
 *
 * It is a cap on a **stored** value and not only on a drawn one, which is the reason it is here and
 * not in the template: this sits in a `LoroMap` key, and a map key is a last-write-wins register that
 * carries its whole value in every op (ADR 0110). An uncapped preview would put a paste of somebody's
 * stack trace into the room's configuration on every message.
 */
export const PREVIEW_LIMIT = 140;

/** A message as one line: no newlines, no runs of space, and never longer than {@link PREVIEW_LIMIT}. */
function previewOf(text: string): string {
    const line = text.replace(/\s+/gu, " ").trim();
    return line.length > PREVIEW_LIMIT ? `${line.slice(0, PREVIEW_LIMIT - 1).trimEnd()}…` : line;
}

/**
 * The two fields a room's row draws, from the message that is its newest.
 *
 * Three cases, and the two that are not "somebody said words" are the ones worth naming. A message
 * that **carried a file** usually has no text at all, so the file's name is the line — otherwise the
 * newest thing in the room is a blank, which reads as a preview that failed rather than as a
 * picture. A **system** message (`uj`, `ul`, `room_changed_topic`) has no text either and is not
 * something anybody said, so it is described rather than quoted and nobody is credited with it.
 */
export function previewFor(message: ChatMessage): { lastText: string; lastBy: string } {
    // The words, not the markup: a quote's URL or a pasted link used to take most of the 140.
    const said = previewOf(previewText(wordsOf(message)));
    if (message.system) {
        return { lastText: said || "Somebody joined or left", lastBy: "" };
    }
    const by = message.authorName || message.username;
    if (said) {
        return { lastText: said, lastBy: by };
    }
    // A forward is a bare link to the original, so its words are the quoted message's.
    const quoted = previewOf(previewText(message.quotes?.[0]?.text ?? ""));
    if (quoted) {
        return { lastText: quoted, lastBy: by };
    }
    const file = message.file ?? message.quotes?.[0]?.files[0];
    const picture = message.pictures?.[0];
    return { lastText: file ? previewOf(file.name) : picture ? previewOf(pictureLabel(picture)) : "", lastBy: by };
}

/**
 * Everything a message says in words: its text, then what an app's blocks say (ADR 0230).
 *
 * A poll's question is in its blocks, and an app may leave `msg` empty, so a reader of `markdown`
 * alone — a title, a preview, a search, the agent — could find a message with nothing in it. Still RocketChat's
 * dialect, as `markdown` is; whoever stores it translates both together.
 */
export function wordsOf(message: Pick<ChatMessage, "markdown" | "blocks">): string {
    const blocks = message.blocks ? blocksText(message.blocks) : "";
    // Untouched when there is nothing to add, so no ordinary message reads any differently.
    if (!blocks) {
        return message.markdown;
    }
    // The Poll app writes its question into `msg` as well as its first section, so the text is left
    // out when the blocks already say it — or the title, the preview and search read it twice.
    const said = message.markdown.trim();
    return said && !blocks.includes(said) ? `${said}\n\n${blocks}` : blocks;
}

export interface ChatRoom {
    /** RocketChat's room id. Stable, and what the mirror keys on. */
    id: string;
    /** `#general` without the hash, or the other person's display name for a direct message. */
    name: string;
    /** `c` public, `p` private, `d` direct. Kept so a listing can say what kind of room this is. */
    kind: string;
    /**
     * The room this one hangs off, for a discussion. RocketChat models a discussion as an ordinary
     * room with a `prid`, which is why a client that only looks at `t` shows them as loose channels
     * with machine-generated names.
     */
    parentRoomId: string | undefined;
    topic: string;
    /** How many messages this account has not read. What the rail's badge shows. */
    unread: number;
    /**
     * When something was last said here, as the room reports it. Undefined for a room nobody has
     * spoken in.
     *
     * Read for two things. The rail sorts each section by it, most recent first, which is the order
     * RocketChat's own sidebar uses and the one a person looking for "the conversation I was just in"
     * expects. And an upstream search has to pick which rooms to ask (ADR 0062): `chat.search` is per
     * room, and "the ones that are alive" is the only ordering that makes eight requests worth more
     * than eighty.
     */
    lastAt: string | undefined;
    /**
     * The newest message in one line, and who said it — what a rail draws under the room's name when
     * it has the width for it (`RoomFace`, the phone's two-line row).
     *
     * Both are **previews and not content**: flattened to a line and cut at {@link PREVIEW_LIMIT}, so
     * that a room's configuration cannot grow with what is said in it. A room whose messages the
     * mirror has is the room's own transcript's job; this is the one line a list shows.
     *
     * Undefined where the server does not say. RocketChat keeps a room's last message only while
     * `Store_Last_Message` is on, and it is a setting an administrator can turn off — so a rail has
     * to draw a row with no preview and not a row with a gap in it.
     */
    lastText?: string;
    /** The display name of whoever said it — "Ben Okafor". A channel's row says who spoke; a direct message's does not. */
    lastBy?: string;
    /**
     * When the room itself was made, as the server reports it (`ts`). Undefined where the listing did
     * not carry one — an older server, or a room this account reached some other way.
     *
     * The mirror writes it onto the container as the room's own creation date (ADR 0184), so rooms
     * can be ordered by when each conversation started rather than by the minute this instance first
     * listed them, which is one minute for all of them.
     */
    createdAt: string | undefined;
    /**
     * Who is in a direct message, by handle, this account included — as RocketChat lists them.
     * Absent for every other kind of room: a channel's membership is a directory, and the rail only
     * needs faces for the rooms that *are* people.
     */
    members?: string[];
    /**
     * The other person in a one-to-one direct message, by handle — RocketChat's own name for the room,
     * which it keeps current when either side is renamed. The face is theirs whatever this account
     * believes its own handle to be, which `members` less that belief cannot promise.
     */
    peer?: string;
    /** How many people the room has, as the server counts them. What a group message shows instead of a face. */
    memberCount?: number;
}

/**
 * Which section a room belongs in.
 *
 * A discussion first, because a discussion *is* a `c` or a `p` and would otherwise be filed as a
 * channel — which is how it looks in every client that forgets to check `prid`, complete with the
 * random slug RocketChat gives it for a name.
 */
export function groupOf(room: Pick<ChatRoom, "kind" | "parentRoomId">): RoomGroup {
    if (room.parentRoomId) {
        return "discussions";
    }
    return room.kind === "d" ? "direct" : "channels";
}

export interface ChatAttachment {
    filename: string;
    contentType: string;
    content: Uint8Array;
}

/** One emoji and everybody who reacted with it. `:thumbsup:` as RocketChat writes it, colons included. */
export interface ChatReaction {
    emoji: string;
    usernames: string[];
}

/**
 * A message quoted inside another, as RocketChat hands it over: a `message_link` attachment.
 *
 * RocketChat builds one whenever a message carries a link to another message on its own server — a
 * reply quoting something, and also a **forward**, which is nothing but such a link posted into
 * another room. A quote of a message this mirror holds is drawn as an embed of that container; this
 * is what is left to draw when it does not, which for a forward is nearly always, because the
 * original is in another room.
 */
export interface ChatQuote {
    /** The quoted message's id, from the link's `msg` parameter. */
    messageId: string;
    /** Who wrote it, as RocketChat names them on the card — usually the handle. */
    author: string;
    /** What it said, in RocketChat's own markdown. */
    text: string;
    /** ISO 8601: when it was said. */
    at: string | undefined;
    /** The files it carried, by their identity, as {@link ChatMessage.file} names one. */
    files: { id: string; name: string; contentType: string }[];
}

export interface ChatMessage {
    id: string;
    /** ISO 8601: when it was said. What the transcript orders by and what a reader sees. */
    at: string;
    /**
     * ISO 8601: when it last *changed* — an edit, a reaction, a reply. The mirror's high-water mark,
     * because a message whose reactions changed has the same `at` it always had, and paging by `at`
     * is how the first version of this mirror never noticed a single reaction.
     */
    updatedAt: string;
    authorId: string;
    /** The display name — "Ben Okafor". Empty when the account has never set one. */
    authorName: string;
    /** The handle — "ben". Always present, and what RocketChat itself falls back to. */
    username: string;
    /** The message text. RocketChat's own format is close enough to markdown to be treated as it. */
    markdown: string;
    /**
     * The file this message uploaded, if it did — its identity, not its bytes.
     *
     * Separated on purpose: a channel's history is cheap and its attachments are not, so the mirror
     * reads the history, decides which files it does not already have, and asks for only those
     * through {@link ChatSource.fetchFile}.
     */
    file: { id: string; name: string; contentType: string } | undefined;
    /** A join/leave/topic-change notice rather than something somebody said. */
    system: boolean;
    /** The message this one replies to, for a threaded reply. RocketChat's `tmid`. */
    threadId: string | undefined;
    /** How many replies this message has, when it is the head of a thread. */
    replyCount: number;
    reactions: ChatReaction[];
    /** Set when the message has been edited upstream, so the reader can be told. */
    editedAt: string | undefined;
    /** The messages this one quotes or forwards, as the server attached them. Absent when none. */
    quotes?: ChatQuote[];
    /**
     * What an app drew in this message — a poll, a form — read through the whitelist in
     * `../src/lib/uikit.ts` (ADR 0230). Absent for a message with none, and for one whose blocks are
     * past `BLOCKS_LIMIT`, which keeps its words and loses its buttons.
     */
    blocks?: UiBlock[];
    /**
     * Pictures the message shows from a URL rather than as an upload — a Giphy GIF in an attachment,
     * a link to a picture, an app's image block (`../src/lib/pictures.ts`). Absent when none.
     */
    pictures?: ChatPicture[];
}

/** One custom emoji an administrator uploaded to the chat server (`emoji-custom.list`). */
export interface ChatCustomEmoji {
    /** RocketChat's id, which is what a deletion is reported by. */
    id: string;
    /** `partyparrot` — what goes between the colons. */
    name: string;
    aliases: string[];
    /** The picture's file extension, which is half of its address: `/emoji-custom/<name>.<ext>`. */
    extension: string;
    /** ISO 8601: when it last changed, so an unchanged one is not downloaded again. */
    updatedAt: string;
}

/** A press on an app's button or menu, as RocketChat is told about it (ADR 0230). */
export interface ChatInteraction {
    /** The app that drew the element — from the stored blocks, never from the browser. */
    appId: string;
    roomId: string;
    messageId: string;
    blockId: string;
    actionId: string;
    value: string | undefined;
    /** The gesture's id, when the caller listens for a form the app may open in answer (ADR 0231). */
    triggerId?: string;
}

/**
 * Somebody on the chat server, as the platform stores them: a person, not a participant in one room.
 *
 * The status vocabulary is RocketChat's own — `online`, `away`, `busy`, `offline` — because that is
 * what the dot beside a name means to anybody who has used the product this mirrors, and inventing a
 * fourth word for "busy" would make two clients disagree about the same person.
 *
 * `email` is here because a person is one person: the same human is a handle in a chat and an address
 * in a mail, and an invitation has to be able to reach them either way.
 */
export interface ChatUser {
    /** RocketChat's user id. Stable across renames, which usernames are not. */
    id: string;
    username: string;
    /** The display name — "Ben Okafor". Empty when the account has never set one. */
    name: string;
    status: "online" | "away" | "busy" | "offline";
    /** The line somebody writes beside their name: "on holiday until the 8th". */
    statusText: string;
    /** Their primary address, when the server lets this account see it. */
    email: string;
    roles: string[];
}

/** What one pass over a room's history found. */
export interface ChatHistory {
    messages: ChatMessage[];
    /** Ids of messages that have been deleted upstream since the mark. */
    deletedIds: string[];
    /** The new mark: the newest `updatedAt` seen, or the old one when nothing moved. */
    mark: string;
    /**
     * More changes wait past `mark`: the room was too far behind to be told in one answer, and this is
     * one page of it (`RocketChatSource.fetchSincePaged`). Asking again from `mark` gets the next.
     */
    more?: boolean;
}

/**
 * A room somebody is about to make (ADR 0010's shape: the browser asks, the service does it).
 *
 * `private` rather than a `kind` string, because "public or private" is the only part of RocketChat's
 * `t` a person creating a room is choosing — a direct message is not made this way and a discussion
 * has its own shape below.
 */
export interface NewChannel {
    /** What it will be called. RocketChat has rules about this; `roomName` in the browser applies them. */
    name: string;
    /** A private group rather than a public channel. */
    private: boolean;
    /** Optional, and set in a second call: neither create endpoint takes one. */
    topic?: string;
    /** Handles to put in it. The account making it is a member either way, so it need not be here. */
    members?: string[];
}

/**
 * A discussion somebody is about to start, under a room that already exists.
 *
 * `parentMessageId` is what makes "start a discussion about *this*" different from "start a
 * discussion": RocketChat marks the message it came from, so the channel keeps a pointer to where the
 * tangent went instead of losing it.
 */
export interface NewDiscussion {
    /** The room it hangs off — RocketChat's `prid`. */
    parentRoomId: string;
    name: string;
    /** The message it was started from, when it was started from one. */
    parentMessageId?: string;
    /** The first thing said in it, posted as the opening message. */
    message?: string;
    members?: string[];
}

export interface ChatSource {
    /** The rooms this account is in. Never every room on the server. */
    listRooms(): Promise<ChatRoom[]>;
    /**
     * What has changed in a room since the mark, oldest first.
     *
     * With a mark, only what has been written or touched after it; without one, the newest `limit`
     * and no more. There is deliberately no way to ask for everything.
     *
     * The whole room rather than its id, because RocketChat's history endpoints are per room *kind* —
     * a private group read through `channels.history` is a 403, which is how the first version of
     * this mirrored public channels and quietly nothing else.
     */
    fetchSince(room: ChatRoom, limit: number, since: string | undefined): Promise<ChatHistory>;
    /**
     * The `limit` messages immediately *older* than `before`, oldest first.
     *
     * What scrolling upwards is made of. It is the only way to reach a room's past at all: the first
     * pass takes one window of the newest messages and stops, so everything above it exists upstream
     * and nowhere else until somebody asks for it.
     */
    fetchBefore(room: ChatRoom, limit: number, before: string): Promise<ChatHistory>;
    /**
     * What the **server** finds in one room, which is not the same question as what is mirrored
     * (ADR 0062).
     *
     * Per room, because that is the only message search RocketChat has: `chat.search` takes a
     * `roomId` and there is no endpoint that spans the ones an account is in. Everything above this
     * therefore decides *which* rooms and how many, and this asks about exactly one.
     *
     * Newest first, as the server answers. The messages are the same shape a history page carries, so
     * a hit that somebody clicks is stored by the same writer as everything else.
     */
    searchMessages(room: ChatRoom, text: string, limit: number): Promise<ChatMessage[]>;
    /**
     * One message by its upstream id, for mirroring the thing somebody clicked.
     *
     * Undefined when the server no longer has it — deleted between the search and the click, or in a
     * room this account has since left. That is a fact to report rather than an error to raise.
     * With `roomId`, also undefined when the message is in any other room.
     */
    fetchMessage(messageId: string, roomId?: string): Promise<ChatMessage | undefined>;
    /** The bytes of one uploaded file. Undefined when the server no longer has it — retention. */
    fetchFile(file: { id: string; name: string; contentType: string }): Promise<ChatAttachment | undefined>;
    /**
     * Somebody's profile picture, as the server has it.
     *
     * Fetched here rather than in the browser because the browser cannot: plugin code is held to
     * `img-src 'self'` (ADR 0005), so an avatar from a chat server on another host is not a
     * request it is able to make. Mirrored to a blob, it is same-origin like every other image.
     */
    fetchAvatar(username: string): Promise<ChatAttachment | undefined>;
    /**
     * A picture a message shows from a URL (`ChatMessage.pictures`), fetched by the service because
     * the browser may not (`img-src 'self'`). A path on the chat server goes with this account's
     * session; anything else is fetched as content (`safePublicFetch`, ADR 0034) with nothing that
     * identifies the reader. Undefined for anything that is not a picture or is too heavy to keep.
     * Optional so that a source which cannot fetch pictures simply has none.
     */
    fetchPicture?(url: string): Promise<ChatAttachment | undefined>;
    /**
     * The server's custom emoji: everything when `since` is absent, otherwise what changed after it
     * and the ids of what was deleted. Optional, like {@link fetchPicture}.
     */
    listCustomEmoji?(since?: string): Promise<{ update: ChatCustomEmoji[]; remove: string[] }>;
    /** One custom emoji's picture. */
    fetchCustomEmoji?(emoji: ChatCustomEmoji): Promise<ChatAttachment | undefined>;
    /**
     * The people behind a list of handles.
     *
     * One call per person, because RocketChat's `users.info` is per user and `users.list` is an
     * admin-only listing of *everybody on the server* — which is both a permission this account may
     * not have and a great deal more than the mirror wants. What it wants is the people this account
     * has actually seen.
     *
     * A handle the server refuses to talk about is simply missing from the answer: a deactivated
     * account, or one this account may not look up, is not an error worth failing a sync pass for.
     */
    fetchUsers(usernames: string[]): Promise<ChatUser[]>;
    /**
     * Opens the direct room with somebody, and answers with its id — creating it if this is the
     * first word ever exchanged.
     *
     * RocketChat's `im.create` is idempotent, which is what makes "start a chat" a button rather
     * than a question: pressing it twice reaches the same conversation.
     */
    openDirect(username: string): Promise<string>;
    /**
     * Makes a room: a public channel, or a private group.
     *
     * One method for both, because they are one decision as far as anybody making a room is
     * concerned — RocketChat happens to spell them `channels.create` and `groups.create`, which is
     * this file's problem and nobody else's.
     *
     * Answers with the new room's upstream id, which the caller then finds a container for by
     * mirroring: nothing here writes to the tree, exactly as {@link openDirect} does not.
     */
    createChannel(request: NewChannel): Promise<string>;
    /**
     * Makes a discussion under a room — RocketChat's own way of taking a tangent out of a channel
     * without starting a channel for it.
     *
     * A discussion **is** a room with a `prid`, which is why this answers the same thing
     * {@link createChannel} does and why the mirror files what comes back under "Discussions"
     * without being told (`groupOf`).
     */
    createDiscussion(request: NewDiscussion): Promise<string>;
    /**
     * Posts a message. `threadId` makes it a reply inside that thread rather than a new line.
     *
     * Answers with the **upstream id of what was posted**, when the server says: that is what lets a
     * caller point at the message afterwards, once the mirror has made a container for it. Optional
     * because a server that does not report one has still delivered the message.
     */
    send(roomId: string, markdown: string, options?: { threadId?: string }): Promise<string | undefined>;
    /** Uploads a file to a room, with an optional message alongside it. Answers as {@link send} does. */
    upload(
        roomId: string,
        file: ChatAttachment,
        options?: { markdown?: string; threadId?: string }
    ): Promise<string | undefined>;
    /**
     * Presses a button or picks from a menu that an app drew in a message (ADR 0230), as this account.
     *
     * The app decides what happens. Usually it rewrites the message — a vote counted — and that comes
     * back as an edit like any other; sometimes it asks to open a dialog, which is answered as `view`.
     */
    interact(request: ChatInteraction): Promise<UiAnswer>;
    /** The slash commands this account can run (ADR 0231). Optional: a test source has none. */
    commands?(): Promise<ChatCommand[]>;
    /** Adds or removes this account's reaction. RocketChat's emoji, colons included. */
    react(messageId: string, emoji: string, on: boolean): Promise<void>;
    /**
     * Rewrites a message already sent. The server is the authority on whether that is allowed — see
     * {@link ChatSource.serverSettings} for what it will say about it in advance.
     */
    edit(roomId: string, messageId: string, markdown: string): Promise<void>;
    /**
     * What the server says about itself, for the three things a client cannot behave correctly without.
     *
     * `editing` is whether this server allows a message to be rewritten and the number of minutes
     * after which it stops — `0` being "no limit", the server's own convention. It is asked so that a
     * client can *offer* the gesture honestly rather than offering it always and failing half the
     * time; it is not a permission check, since the server checks on every edit and its clock counts.
     *
     * `siteUrl` is the address this server calls itself by, and quoting does not work without it: a
     * quote is a link to a message, and the server only turns one into a quote when it is written
     * against exactly this host (`../src/quote.ts`). Empty when the server would not say, which turns
     * quoting off rather than guessing.
     *
     * `uploads` is what the server will take as an attachment, as its two lists: `allow` from
     * `FileUpload_MediaTypeWhiteList` and `deny` from `…BlackList`. It is asked so that a composer can
     * *negotiate* an export the server will accept — a diagram's best export is an SVG, and the stock
     * blacklist refuses `image/svg+xml`, so without this a diagram dropped into a message came back
     * `400 error-invalid-file-type`. **The two empties mean opposite things** (an empty allow list
     * allows everything, an empty deny list denies nothing) and both are reported as empty when the
     * server would not say; deciding what an unanswered server means is the reader's job, not this
     * one's.
     */
    serverSettings(): Promise<{
        editing: { allowed: boolean; minutes: number };
        siteUrl: string;
        uploads: { allow: string[]; deny: string[] };
    }>;
    /**
     * Tells the server this account has read everything in a room — what opening it does in every
     * other client.
     *
     * Upstream and not merely here, because `unread` is **not ours**: it is read off the subscription
     * on every pass ({@link listRooms}), so a count zeroed only on our own container comes back
     * on the next one wearing the server's answer. Telling RocketChat is the only version of
     * this that stays told — and it is also the honest one, since a conversation read in Note has
     * genuinely been read, and the phone in somebody's pocket should stop saying otherwise.
     */
    markRead(roomId: string): Promise<void>;
    /**
     * The handle this account is signed in *as*, asked of the server rather than of the settings.
     *
     * It exists because half the plugin needs to know which messages are yours — the composer's ↑
     * correction, the "you" beside your own name in People — and the account's own username is not
     * something the settings can be relied on for: an account that signs in with a personal access
     * token never types one (ADR 0010), and the box is not even drawn for it.
     *
     * Empty when the server will not say, which costs those two things and nothing else.
     */
    whoami(): Promise<string>;
    /**
     * The account's user id, which — unlike the handle — survives the account being renamed. Optional
     * because only the real source has a session to read it from.
     */
    whoamiId?(): Promise<string>;
    close(): Promise<void>;
}

/**
 * How an account signs in (ADR 0010).
 *
 * `password` is `/api/v1/login` with the two things a person types. `token` is a **personal access
 * token**, which the same endpoint takes as `resume` — the route RocketChat's own clients use to come
 * back to a session they already had. It is the better one where the server allows it: revocable by
 * itself, unaffected by a password change, and the only one of the two that a two-factor account can
 * use at all.
 */
type ChatAuthMethod = "password" | "token";

export interface ChatAccountSettings {
    url: string;
    auth: ChatAuthMethod;
    username: string;
    password: string;
    /** The personal access token, for `token`. Empty otherwise. */
    token: string;
    /**
     * How many messages one page of history is — the first window of a room, and each step of
     * scrolling up through it afterwards.
     *
     * Not "how much of this server to mirror": there is no setting for that, because the answer is
     * "what somebody has looked at". A company's RocketChat has years in it and adding the account
     * must not read them.
     */
    recent: number;
    /**
     * Whether this server's files and pictures are shown without asking. On unless somebody
     * turns it off: a company's own RocketChat is somewhere people already open everything that is
     * posted, and a "Mark it safe" in front of every screenshot was a click that protected nobody.
     */
    trustFiles: boolean;
}

/**
 * What this account is missing before it can sign in, as the second half of a sentence — or nothing
 * when it can.
 *
 * Here rather than in either caller because both ask the same question of the same settings, and the
 * two used to disagree: the mirror checked for a *username*, which a token account correctly does not
 * have, so a server configured with a personal access token was skipped on every pass with "not
 * configured yet" and mirrored nothing at all.
 */
export function missingCredential(settings: ChatAccountSettings): string | undefined {
    if (!settings.url) {
        return "no server address is stored";
    }
    if (settings.auth === "token") {
        return settings.token ? undefined : "it is set to sign in with a personal access token and none is stored";
    }
    return settings.username && settings.password
        ? undefined
        : "it is set to sign in with a password and one half of it is missing";
}

/** Reads a server container's `config` plus its secrets into settings, applying the defaults. */
export function readSettings(config: Record<string, unknown>, secrets: Record<string, string>): ChatAccountSettings {
    const text = (key: string): string => (typeof config[key] === "string" ? config[key] : "");
    const recent = typeof config.recent === "number" ? config.recent : 100;
    return {
        // A trailing slash turns every request path into a double slash, which RocketChat answers
        // with a redirect the fetch refuses to follow.
        url: text("url").replace(/\/+$/, ""),
        // An account added before the method was a question sent a username and a password, and must
        // keep doing exactly that.
        auth: text("auth") === "token" ? "token" : "password",
        username: text("username"),
        password: secrets.password ?? "",
        token: secrets.token ?? "",
        recent: Math.min(Math.max(recent, 1), 1000),
        trustFiles: trustsFiles(config)
    };
}

/** {@link ChatAccountSettings.trustFiles}, from a server container's `config` alone. */
export function trustsFiles(config: Record<string, unknown>): boolean {
    return config.trustFiles !== false;
}
