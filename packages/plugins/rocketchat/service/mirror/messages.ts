import { configOf, type Container } from "@note/protocol";
import { fromRocketChat } from "../../src/lib/outbound.js";
import { embedQuotes, quoteBlock } from "../../src/lib/quote.js";
import type { UiBlock } from "../../src/lib/uikit.js";
import { pictureLabel, type ChatPicture } from "../../src/lib/pictures.js";
import { wordsOf, type ChatMessage } from "../source.js";
import { textAt } from "./platform.js";

/**
 * A chat message as the mirror stores it (§7.7): the config a message container carries, its title and
 * its body, its dates, and the decisions made from them — what is news, what lies outside the window,
 * which reactions are new, and whether what was written in Note stands (ADR 0025).
 *
 * Pure, and a module of its own for that reason: every writer of messages — a read of a room, the
 * socket, an import, the upkeep after a pass — makes these same decisions, and none needs I/O for them.
 */

/** The config of a message container: who said it when, what it carries, and what Note wrote of it. */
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

/** The container type a room's messages are. What an import discards, and what it writes again. */
export const messageType = "rocketchat-message";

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
export function withQuotedFile(message: ChatMessage, stored: Map<string, Container>): ChatMessage {
    if (message.file) {
        return message;
    }
    const file = message.quotes?.find((quote) => !stored.has(quote.messageId))?.files[0];
    return file ? { ...message, file } : message;
}

/** The title of a message that has neither words nor a file. */
export const NO_TEXT = "(no text)";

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
export function sourceDates(message: ChatMessage): { sourceCreatedAt?: string; sourceUpdatedAt?: string } {
    return {
        ...(message.at ? { sourceCreatedAt: message.at } : {}),
        ...(message.editedAt ? { sourceUpdatedAt: message.editedAt } : {})
    };
}

/** A message written in Note, carried across an import that rewrites its room (ADR 0025). */
export interface WrittenMessage {
    text: string;
    sent?: string;
    alsoMessageIds: string[];
    /** The containers embedded in it, parked in a holder while the room is rewritten. */
    children: string[];
}

/** The upstream ids a message written in Note absorbed besides its own. */
export function absorbedIds(container: Container): string[] {
    const ids = (configOf(container) as Partial<ChatMessageConfig>).alsoMessageIds;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/** Whether a message body has any words in it — what `hasText` records. */
export function saysSomething(markdown: string): boolean {
    return markdown.trim().length > 0;
}

/** The config a message is stored with, from what RocketChat says about it. */
export function messageConfig(message: ChatMessage): ChatMessageConfig {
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
export function writtenConfig(config: ChatMessageConfig): ChatMessageConfig {
    const rest = { ...config };
    delete rest.pictures;
    return rest;
}

/**
 * The config a mirrored message is stored with, and whether it `keeps` what was written in Note
 * rather than taking RocketChat's words.
 */
export function storedConfig(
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
export function bodyOf(message: ChatMessage, stored: Map<string, Container>): string {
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
