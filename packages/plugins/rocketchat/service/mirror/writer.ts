import { configOf, type BlobSafety, type Container } from "@note/protocol";
import { quotedIds } from "../../src/lib/quote.js";
import type { ChatMessage, ChatRoom, ChatSource } from "../source.js";
import { attachFile, attachPictures } from "./attachments.js";
import {
    absorbedIds,
    before,
    bodyOf,
    isNews,
    messageConfig,
    messageType,
    newReactions,
    saysSomething,
    sourceDates,
    storedConfig,
    titleOf,
    windowStart,
    withQuotedFile,
    writtenConfig,
    type ChatMessageConfig,
    type WrittenMessage
} from "./messages.js";
import { datesMoved, fileSafety, same, textAt, type MirrorIo } from "./platform.js";
import { announce, announceReactions } from "./triggers.js";

/**
 * The one writer of a room's messages (ADR 0069): what a room already holds, read only as far back as the
 * question needs; new messages stored with their files and pictures, changed ones updated, deleted ones
 * taken out — and the news announced.
 *
 * A module of its own because every way a message is learnt — a read of the room, the socket, a search
 * hit, an import — ends here, and that is what keeps them storing the same thing.
 */

/**
 * New and changed messages written into a room, and deleted ones taken out — however they were
 * learnt: a read of the room (`ChatMirror.syncRoom`) or the realtime socket (`ChatMirror.applyMessages`).
 * One writer for both, which is what lets the socket's messages be stored at all (ADR 0069).
 *
 * `mark` is the room's `lastSync`, which decides what is news. Returns early, leaving the rest
 * unwritten, at the first message that cannot be stored — so a read's mark is not moved over it.
 */
export async function writeRoom(
    io: MirrorIo,
    source: ChatSource,
    room: ChatRoom,
    container: Container,
    history: { messages: ChatMessage[]; deletedIds: string[] },
    mark: string,
    speakers: Set<string>,
    server: Container
): Promise<boolean> {
    const stored = await storedForWrite(io, container.id, history);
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
                    await updateMessage(io, existing, message, stored, room, server, source, self);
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
                const message_ = await storeMessage(io, source, container, message, stored, fileSafety(server));
                if ((!self || message.username !== self) && isNews(message, mark)) {
                    await announce(io, message_, message, room, server);
                }
            }
        } catch (error) {
            // Stop at the first failure rather than skipping past it: the mark must not advance
            // over a message that is not here, or it never will be.
            io.logger.warn(`could not store message ${message.id}`, error);
            return false;
        }
    }

    await dropDeleted(io, history.deletedIds, stored);
    return true;
}

/**
 * The rows of a room that a {@link writeRoom} of `history` needs, by upstream id: from its oldest
 * written message on plus the deleted ids, the whole room when a new message quotes one outside
 * that, and none at all when there is nothing to write or delete.
 */
async function storedForWrite(
    io: MirrorIo,
    roomContainerId: string,
    history: { messages: ChatMessage[]; deletedIds: string[] }
): Promise<Map<string, Container>> {
    const written = history.messages.filter((message) => !message.system);
    // Nothing to write and nothing to delete needs nothing from the room; the mark still moves below.
    const stored =
        written.length === 0 && history.deletedIds.length === 0
            ? new Map<string, Container>()
            : await storedMessages(io, roomContainerId, {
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
        for (const [id, child] of await storedMessages(io, roomContainerId)) {
            stored.set(id, child);
        }
    }
    return stored;
}

/** Deletes the rows this room holds for messages deleted upstream; a refused delete is let go. */
async function dropDeleted(io: MirrorIo, deletedIds: string[], stored: Map<string, Container>): Promise<void> {
    for (const deletedId of deletedIds) {
        const gone = stored.get(deletedId);
        if (gone) {
            // Deleted upstream, deleted here. A mirror that kept it would be the only copy of a
            // message somebody has taken back, which is not a record — it is a leak.
            await io.client.deleteContainer(gone.id).catch(() => undefined);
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
export async function storedMessages(
    io: MirrorIo,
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
        const page = await io.client.listChildren(roomContainerId, { dir: "desc", limit: 200, after });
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
 * A message that is already here and has changed upstream: an edit, or somebody reacting to it.
 *
 * One-way and last-write-wins, silently, which is the rule for every mirror in this product
 * (D3): what RocketChat says is what this shows, and there is no version of this that asks.
 */
async function updateMessage(
    io: MirrorIo,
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
        await io.client.writeContent(container.id, bodyOf(message, stored), "replace");
    }
    if (!same(configOf(container), config) || container.title !== titleOf(message) || datesMoved(container, dates)) {
        await io.client.updateContainer(container.id, {
            title: titleOf(message),
            config: config as unknown as Record<string, unknown>,
            // An edit upstream is the one thing that moves a message's own "last changed", and a
            // message this mirror has held since before there were columns for it gets its sent
            // date written the first time a pass looks at it again (ADR 0184).
            ...dates
        });
    }
    if (reread && message.file && held.hasFile !== true) {
        await attachFile(io, source, container, message, fileSafety(server));
    }
    // RocketChat reads a link a moment after the message is saved, so a GIF pasted as a URL first
    // arrives as words and then, on the update, as a picture. Only what is not filed yet is fetched.
    if (!keeps && config.pictures?.length && !same(held.pictures ?? null, config.pictures)) {
        await attachPictures(io, source, container, message, fileSafety(server), true);
    }
    await announceReactions(io, arrived, self, container, message, channel, server);
}

/**
 * One message stored into a room: its container created with its config, dates and body, then its file
 * and pictures filed under it — except for one written in Note (`written`), which holds its own. Added to
 * `stored` at once, so the next message can quote it.
 */
export async function storeMessage(
    io: MirrorIo,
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
    const container = await io.client.createContainer({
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
        content: written?.text ?? bodyOf(message, stored)
    });
    // Known before the next message is written, so that one can quote it: a question and the
    // answer quoting it arrive together far more often than not.
    stored.set(message.id, container);

    // A written message's attachments were the pictures of its embeds, which it holds itself.
    if (written) {
        return container;
    }
    if (message.file) {
        await attachFile(io, source, container, message, safety);
    }
    await attachPictures(io, source, container, message, safety, false);
    return container;
}
