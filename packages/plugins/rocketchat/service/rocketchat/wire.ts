/**
 * RocketChat's documents as this mirror reads them: the raw shapes the REST answers and the realtime
 * socket carry, and the one reader of each — a message, its quotes and pictures, a custom emoji, a
 * person's status, a media-type setting.
 *
 * A module of its own because it is pure: nothing here asks the server anything, and the same reader
 * serves `chat.syncMessages`, a history page and a socket frame (`realtime.ts`), so it must not live
 * behind the class that does the asking.
 */
import type { ChatCustomEmoji, ChatMessage, ChatQuote, ChatReaction, ChatUser } from "../source.js";
import { previewFor } from "../source.js";
import { blocksFit, readBlocks, type UiBlock } from "../../src/lib/uikit.js";
import { PICTURES_LIMIT, looksLikePicture, picture, pictureUrl, type ChatPicture } from "../../src/lib/pictures.js";

/** One entry of `subscriptions.get`: this account's membership of a room, which is what a sidebar is drawn from. */
export interface RawSubscription {
    rid: string;
    /** The room's slug, or the other person's *username* for a direct message. */
    name?: string;
    /** What a client shows: the room's display name, or the other person's display name. */
    fname?: string;
    t?: string;
    prid?: string;
    unread?: number;
    open?: boolean;
    /** When the last message in the room was posted. RocketChat's own sidebar sorts by it. */
    lm?: string;
    /** When this account joined the room, which is the last thing that happened in one nobody has spoken in. */
    ts?: string;
    _updatedAt?: string;
}

/** One entry of `rooms.get`: what a room carries that its subscription does not. */
export interface RawRoom {
    _id: string;
    topic?: string;
    /** When the room was created. The room carries it; a subscription's `ts` is when *you* joined. */
    ts?: string;
    /** When the room's last message was posted. Subscriptions carry it only sometimes; the room always does. */
    lm?: string;
    /**
     * The last message itself, which is a whole message document and not a string.
     *
     * Present only while the server's `Store_Last_Message` is on — it is a setting, and one some
     * administrators turn off to keep the rooms collection small — so everything downstream of it is
     * optional and a rail must read fine without it.
     */
    lastMessage?: RawMessage;
    /** The handles in a direct message, this account's among them. Absent or empty for a channel. */
    usernames?: string[];
    usersCount?: number;
}

/** A message document, from a REST answer or a realtime frame — the two are the same document. */
export interface RawMessage {
    _id: string;
    /** The room it was said in. Not carried into a `ChatMessage`; `fetchMessage` checks it. */
    rid?: string;
    ts: string;
    _updatedAt?: string;
    /** Only on an entry of `chat.syncMessages`'s `deleted`. */
    _deletedAt?: string;
    msg?: string;
    /** Present on join/leave/topic messages: `uj`, `ul`, `room_changed_topic`, and friends. */
    t?: string;
    u?: { _id?: string; username?: string; name?: string };
    file?: { _id: string; name?: string; type?: string };
    /** RocketChat's `tmid`: the message this one is a threaded reply to. */
    tmid?: string;
    tcount?: number;
    editedAt?: string;
    reactions?: Record<string, { usernames?: string[] }>;
    attachments?: RawAttachment[];
    /** What an app drew: UIKit blocks, read through `readBlocks` and never trusted as they come. */
    blocks?: unknown;
    /**
     * The links in the text, as the server's link preview read them. `headers.contentType` is there
     * once RocketChat has fetched the URL itself, which it does a moment after the message is saved.
     */
    urls?: { url?: unknown; headers?: { contentType?: unknown }; ignoreParse?: unknown }[];
}

/**
 * The part of a RocketChat attachment this mirror reads. A quote — and so a forward — is one with a
 * `message_link`; a file it carried is a nested attachment of `type: "file"` with its `fileId`.
 */
interface RawAttachment {
    message_link?: string;
    author_name?: string;
    text?: string;
    ts?: string;
    type?: string;
    fileId?: string;
    title?: string;
    /** A picture shown with the attachment: a Giphy GIF, or an upload's own preview (`type: "file"`). */
    image_url?: string;
    image_dimensions?: { width?: unknown; height?: unknown };
    image_type?: string;
    audio_type?: string;
    video_type?: string;
    attachments?: RawAttachment[];
}

/** The quotes a message carries — what a reply quoting a message, or a forward of one, attaches. */
function quotesOf(raw: RawMessage): ChatQuote[] {
    const quotes: ChatQuote[] = [];
    for (const attachment of raw.attachments ?? []) {
        const messageId = attachment.message_link ? messageIdIn(attachment.message_link) : undefined;
        if (!messageId) {
            continue;
        }
        const files = (attachment.attachments ?? [])
            .filter((inner) => inner.type === "file" && typeof inner.fileId === "string" && inner.fileId)
            .map((inner) => ({
                id: inner.fileId!,
                name: inner.title || "attachment",
                contentType: inner.image_type ?? inner.video_type ?? inner.audio_type ?? "application/octet-stream"
            }));
        quotes.push({
            messageId,
            author: attachment.author_name ?? "",
            text: attachment.text ?? "",
            at: typeof attachment.ts === "string" ? attachment.ts : undefined,
            files
        });
    }
    return quotes;
}

/**
 * The pictures a message shows from a URL (`../src/lib/pictures.ts`): an attachment's `image_url` —
 * what Giphy and most integrations post — a link in the text that is a picture, and an app's image
 * blocks. Deduplicated by address and capped at {@link PICTURES_LIMIT}.
 *
 * Not an upload's attachment (`type: "file"`, whose picture is the file the mirror already fetches),
 * and not a quote's (`message_link`), whose pictures are the quoted message's.
 */
export function picturesOf(
    raw: Pick<RawMessage, "attachments" | "urls">,
    blocks: readonly UiBlock[] = []
): ChatPicture[] {
    const found: ChatPicture[] = [];
    const seen = new Set<string>();
    const add = (entry: ChatPicture | undefined): void => {
        if (entry && !seen.has(entry.url) && found.length < PICTURES_LIMIT) {
            seen.add(entry.url);
            found.push(entry);
        }
    };
    for (const attachment of raw.attachments ?? []) {
        if (attachment.message_link || attachment.type === "file" || attachment.fileId) {
            continue;
        }
        const url = pictureUrl(attachment.image_url);
        if (url) {
            add(
                picture(url, attachment.title, attachment.image_dimensions?.width, attachment.image_dimensions?.height)
            );
        }
    }
    for (const link of raw.urls ?? []) {
        const url = pictureUrl(link.url);
        if (!url || link.ignoreParse === true) {
            continue;
        }
        const type = typeof link.headers?.contentType === "string" ? link.headers.contentType : "";
        // The server's own answer when it has one; the address's extension while it has not — and
        // for a server whose link previews are switched off, which never will.
        if (type ? type.startsWith("image/") : looksLikePicture(url)) {
            add(picture(url, undefined, undefined, undefined));
        }
    }
    for (const block of blocks) {
        if (block.type === "image" && block.imageUrl) {
            const url = pictureUrl(block.imageUrl);
            if (url) {
                add(picture(url, block.title?.text || block.altText, undefined, undefined));
            }
        }
    }
    return found;
}

function messageIdIn(link: string): string | undefined {
    const query = link.indexOf("?");
    return query < 0 ? undefined : (new URLSearchParams(link.slice(query + 1)).get("msg") ?? undefined);
}

/** One entry of `emoji-custom.list`, every field unchecked until {@link readCustomEmoji} has read it. */
export interface RawCustomEmoji {
    _id?: unknown;
    name?: unknown;
    /** An array on current servers, a comma-separated string on old ones. */
    aliases?: unknown;
    extension?: unknown;
    _updatedAt?: unknown;
}

/** One entry of `emoji-custom.list`, or undefined for one missing what makes it addressable. */
export function readCustomEmoji(raw: RawCustomEmoji): ChatCustomEmoji | undefined {
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    const extension = typeof raw.extension === "string" ? raw.extension.trim() : "";
    if (!name || !extension || typeof raw._id !== "string") {
        return undefined;
    }
    const aliases = (
        Array.isArray(raw.aliases) ? raw.aliases : typeof raw.aliases === "string" ? raw.aliases.split(",") : []
    )
        .filter((alias): alias is string => typeof alias === "string")
        .map((alias) => alias.trim())
        .filter((alias) => alias.length > 0 && alias !== name);
    return {
        id: raw._id,
        name,
        aliases,
        extension,
        updatedAt: typeof raw._updatedAt === "string" ? raw._updatedAt : ""
    };
}

/** The answer of `users.info`, as much of it as a person in the mirror needs. */
export interface RawUser {
    _id: string;
    username?: string;
    name?: string;
    status?: string;
    statusText?: string;
    roles?: string[];
    emails?: { address?: string; verified?: boolean }[];
}

/** RocketChat's four, and anything else read as offline rather than shown as a word nobody knows. */
export function readStatus(status: string | undefined): ChatUser["status"] {
    return status === "online" || status === "away" || status === "busy" ? status : "offline";
}

/**
 * A RocketChat message document as this mirror reads it — from a REST answer, or from the realtime
 * socket once `ddp.ts` has turned its EJSON dates into ISO strings. The two are the same document
 * (compared field by field against RocketChat 8.8.1 on 2026-09-21), and this is the one reader of it.
 */
export function toMessage(raw: RawMessage): ChatMessage {
    const reactions: ChatReaction[] = Object.entries(raw.reactions ?? {}).map(([emoji, value]) => ({
        emoji,
        usernames: value.usernames ?? []
    }));
    const quotes = quotesOf(raw);
    const blocks = readBlocks(raw.blocks);
    const pictures = picturesOf(raw, blocks);
    return {
        id: raw._id,
        at: raw.ts,
        // A message RocketChat has never touched since has no `_updatedAt` in some payloads; its
        // own timestamp is then the truth about when it last changed.
        updatedAt: raw._updatedAt ?? raw.ts,
        authorId: raw.u?._id ?? "",
        authorName: raw.u?.name ?? "",
        username: raw.u?.username ?? "",
        markdown: raw.msg ?? "",
        file: raw.file?._id
            ? {
                  id: raw.file._id,
                  name: raw.file.name ?? "attachment",
                  contentType: raw.file.type ?? "application/octet-stream"
              }
            : undefined,
        system: typeof raw.t === "string" && raw.t.length > 0,
        threadId: raw.tmid,
        replyCount: typeof raw.tcount === "number" ? raw.tcount : 0,
        reactions,
        editedAt: raw.editedAt,
        ...(quotes.length > 0 ? { quotes } : {}),
        ...(blocks.length > 0 && blocksFit(blocks) ? { blocks } : {}),
        ...(pictures.length > 0 ? { pictures } : {})
    };
}

/**
 * A room's last message as the two fields a row draws, or nothing when the server did not send one.
 *
 * Through {@link toMessage} rather than off the raw document, so that "what counts as a system
 * message" and "where the author's name lives" are answered in one place for a preview and for the
 * transcript both.
 */
export function previewFields(raw: RawMessage | undefined): { lastText?: string; lastBy?: string } {
    if (!raw?._id || typeof raw.ts !== "string") {
        return {};
    }
    const { lastText, lastBy } = previewFor(toMessage(raw));
    return { ...(lastText ? { lastText } : {}), ...(lastBy ? { lastBy } : {}) };
}

/**
 * A message the realtime socket carried, or undefined when the frame is not a whole message.
 *
 * The frame's first argument *is* the message document `chat.syncMessages` would return (ADR 0069),
 * so it goes through {@link toMessage} like every other — there is one reader, not two. Anything
 * missing its id or its timestamp is left to a read of the room instead.
 */
export function messageFromFrame(record: unknown): ChatMessage | undefined {
    if (typeof record !== "object" || record === null) {
        return undefined;
    }
    const raw = record as Partial<RawMessage>;
    if (typeof raw._id !== "string" || !raw._id || typeof raw.ts !== "string" || Number.isNaN(Date.parse(raw.ts))) {
        return undefined;
    }
    return toMessage(raw as RawMessage);
}

/**
 * One of RocketChat's media-type settings, as a list.
 *
 * Comma-separated on the wire and routinely spaced (`image/*, application/pdf`), empty for "no
 * list" — which means *everything* for the whitelist and *nothing* for the blacklist, so the two
 * empties mean opposite things and neither is decided here. Lower-cased because a MIME type is an
 * identity and two spellings of one identity is a bug in every comparison downstream.
 */
export function mediaTypes(value: unknown): string[] {
    return typeof value === "string"
        ? value
              .split(",")
              .map((entry) => entry.trim().toLowerCase())
              .filter(Boolean)
        : [];
}
