import type { JobControl } from "@note/plugin-sdk-server";
import { configOf, type Container } from "@note/protocol";
import type { ChatAccountSettings, ChatMessage, ChatRoom, ChatSource } from "../source.js";
import { putBackWritten, releaseAside, setAsideWritten } from "./aside.js";
import { messageType, type WrittenMessage } from "./messages.js";
import { textAt, type MirrorIo } from "./platform.js";
import { storeMessage } from "./writer.js";

/**
 * Importing a room (ADR 0069): its pages collected first, walked backwards from the newest; then, in one
 * turn of the server's queue, what it held discarded and the collection written oldest first, with the
 * messages written in Note carried across (`aside.ts`).
 *
 * A module of its own because it is the one writer that rewrites a room instead of adding to it, and its
 * phases and their order are the decision; `ChatMirror.runImport` only schedules them.
 */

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

/** What the writing half of an import is told about the room as the import found it, and who it heard from. */
interface ImportContext {
    markBefore: string | undefined;
    arrivedBefore: number;
    /** How many times the socket has written into each room (`ChatMirror.arrivals`). */
    arrivals: ReadonlyMap<string, number>;
    speakers: Set<string>;
}

/** The writing half of an import: one turn of the queue, from the discard to the new mark. */
export async function writeImport(
    io: MirrorIo,
    source: ChatSource,
    container: Container,
    room: ChatRoom,
    settings: ChatAccountSettings,
    options: ImportOptions,
    collected: { messages: Map<string, ChatMessage>; reachedStart: boolean; mark: string },
    context: ImportContext
): Promise<ImportReport> {
    const { messages, reachedStart } = collected;
    const speakers = context.speakers;
    let mark = collected.mark;
    if (
        textAt(container, "lastSync") !== context.markBefore ||
        (context.arrivals.get(container.id) ?? 0) !== context.arrivedBefore
    ) {
        // The room was read, or written into from the socket, while its pages were being fetched,
        // so it holds messages the collection may not: whatever arrived after the newest page. They
        // are about to be discarded, so they are asked for again and written with the rest. The
        // socket's writes need saying separately because they leave the mark alone (ADR 0069).
        mark = (await foldSince(source, room, settings.recent, messages, mark || context.markBefore)) || mark;
    }

    // Messages sent from Note hold what was written and the containers embedded in it, and
    // the discard below would take both (ADR 0025). Their children wait in a holder.
    const written = await setAsideWritten(io, container);
    await io.client.discardChildren(container.id, [messageType]);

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
            await storeImported(io, source, container, message, stored, settings, written.byId.get(message.id));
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
            io.logger.warn(`could not store message ${message.id} while importing ${room.name}`, error);
        }
    }
    await releaseAside(io, written.holder, container);

    await markImported(io, container, reachedStart, options.depth, mark);

    return { added, reachedStart, cancelled: false };
}

/**
 * One message of an import, stored into the room — and, for one sent from Note (`kept`), what it
 * held put back under it.
 */
async function storeImported(
    io: MirrorIo,
    source: ChatSource,
    container: Container,
    message: ChatMessage,
    stored: Map<string, Container>,
    settings: ChatAccountSettings,
    kept: WrittenMessage | undefined
): Promise<void> {
    const stored_ = await storeMessage(
        io,
        source,
        container,
        message,
        stored,
        settings.trustFiles ? "safe" : "unsafe",
        {},
        kept
    );
    if (kept) {
        await putBackWritten(io, stored_, kept);
    }
}

/**
 * What happened in a room since `since`, folded into an import's collected `messages`: new and
 * changed ones set (system messages left out), deleted ones taken away. Answers the read's mark.
 */
async function foldSince(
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
async function markImported(
    io: MirrorIo,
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
    await io.client.updateContainer(container.id, { config: patch });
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
export async function collect(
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
