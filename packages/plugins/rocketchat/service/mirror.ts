import { WarnOnce } from "@note/plugin-sdk-server";
import type { Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import { configOf, type Container } from "@note/protocol";
import type { RoomHints } from "./realtime.js";
import { doing } from "./heap-watch.js";
import { RocketChatSource } from "./rocketchat.js";
import {
    groupOf,
    missingCredential,
    previewFor,
    readSettings,
    type ChatAccountSettings,
    type ChatMessage,
    type ChatRoom,
    type ChatSource,
    type RoomGroup
} from "./source.js";
import { collect, writeImport, type ImportOptions, type ImportReport } from "./mirror/import.js";
import { arrivedInOrder } from "./mirror/messages.js";
import { PeopleIndex, syncAvatars, syncPeople } from "./mirror/people.js";
import { textAt, type AccountAccess } from "./mirror/platform.js";
import { inLine, ServerQueues, type Lane } from "./mirror/queue.js";
import { ensureRoom, ensureSection, findRoom, inScope, mirroredRooms, roomOf, type RoomScope } from "./mirror/rooms.js";
import { syncCustomEmoji, syncSettings } from "./mirror/server-facts.js";
import { RoomUpkeep } from "./mirror/upkeep.js";
import { storedMessages, storeMessage, writeRoom } from "./mirror/writer.js";

/**
 * Mirroring a RocketChat server into the tree: server → section → room → message.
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

/** What a mirror is made with: the platform it writes into, and the switches tests turn. */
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

/** Pages of a room's backlog written per turn of a pass (`syncRoom`). */
const CATCH_UP_PAGES = 5;

/** What a pass's listing turn hands the rest of the pass: the open session and every room's row. */
interface ServerListing {
    server: Container;
    settings: ChatAccountSettings;
    source: ChatSource;
    listed: { room: ChatRoom; containerId: string }[];
    containers: Container[];
    speakers: Set<string>;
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
    /** Everything that writes messages for one server, one turn at a time; see {@link ServerQueues}. */
    private readonly queues = new ServerQueues();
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
    /** Which person a handle is, for a status change off the socket. */
    private readonly people: PeopleIndex;
    /** The once-per-room catching up a pass ends with. */
    private readonly upkeep: RoomUpkeep;

    constructor(private readonly deps: MirrorDeps) {
        this.unconfigured = new WarnOnce(deps.logger);
        this.people = new PeopleIndex(deps);
        const account: AccountAccess = {
            accountOf: (serverId) => this.accountOf(serverId),
            connect: (settings) => this.connect(settings)
        };
        this.upkeep = new RoomUpkeep(deps, this.queues, account);
    }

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
        const read = await this.queues.serialize(serverId, () =>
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
        const done = this.queues
            .serialize(serverId, () => {
                // From here on a new arrival starts a turn of its own: this one has already read its batch.
                this.arriving.delete(key);
                return this.writeArrived(serverId, roomId, arrivedInOrder(batch));
            })
            .then((read) => this.afterRead(serverId, read));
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
        const { server, settings } = await this.accountOf(serverId);
        if (missingCredential(settings)) {
            return undefined;
        }
        const room = await this.locateRoom(serverId, roomId);
        if (!room) {
            return "unknown room";
        }

        const container = await this.applyHints(room, hints);
        if (!textAt(container, "lastSync")) {
            // Nobody has opened this room, so there is no window to extend — an unopened room is not
            // fetched, however the news arrived. The unread count above is the whole of what a room like this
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
            await writeRoom(
                this.deps,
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

    /** The server container and its account settings, read from its config and its secrets in that order. */
    private async accountOf(serverId: string): Promise<{ server: Container; settings: ChatAccountSettings }> {
        const server = await this.deps.client.getContainer(serverId);
        const secrets = await this.deps.client.getSecrets(serverId);
        return { server, settings: readSettings(configOf(server), secrets) };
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
            // Only "gone" forgets the room: an outage throws, as `accountOf` before this already does.
            const container = await this.deps.client.findContainer(known);
            if (container && !container.deletedAt && textAt(container, "channelId") === roomId) {
                return container;
            }
            this.roomIds.delete(key);
        }
        const { room } = await findRoom(this.deps, serverId, roomId);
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
        return inLine(this.peopleLine, serverId, async () => {
            // Read now rather than handed in: avatars are written onto this container, and a copy taken
            // before the wait would put back whatever changed on it meanwhile.
            const { server, settings } = await this.accountOf(serverId);
            const source = this.connect(settings);
            try {
                // Asked of the session rather than read off the config: a token account has no username
                // stored anywhere (ADR 0010), and this is what tells it which messages are its own.
                // A lookup that fails is not an answer. It used to fall back to the typed username and
                // mirror that — which, for an account renamed since it was added, is a handle nobody
                // has any more: every direct message drew this account as a second person, and every
                // reaction it made as somebody else's. The last answer the server gave stands instead.
                const asked = await source.whoami().catch(() => undefined);
                const askedId = await source.whoamiId?.().catch(() => undefined); // as above: the stored id stands
                const self = asked ?? (textAt(server, "selfUsername") || settings.username);
                doing(`faces and people for ${speakers.size} speaker(s)`);
                const avatars = await syncAvatars(this.deps, source, server, speakers);
                await syncPeople(this.deps, source, server, speakers, avatars, self, {
                    onlyNew: options.onlyNew ?? false
                });
                if (options.settings) {
                    await syncSettings(this.deps, source, serverId, asked, askedId);
                    doing("the server's settings and custom emoji");
                    await syncCustomEmoji(this.deps, source, serverId);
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
        await this.queues.serialize(server.id, async () => {
            const room = await this.deps.client.getContainer(roomContainerId);
            const config = configOf(room);
            // Only when there is something to change: an update writes a revision and wakes every
            // browser watching this room, and a room opened twice must not do that twice.
            if (config.unread !== 0) {
                await this.deps.client.updateContainer(room.id, { config: { ...config, unread: 0 } });
            }
        });
    }

    /** Somebody's status, as the server just announced it; see {@link PeopleIndex.applyPresence}. */
    applyPresence(serverId: string, username: string, status: string): Promise<void> {
        return this.people.applyPresence(serverId, username, status);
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
        const listing = await this.queues.serialize(serverId, () => this.listServer(serverId), "later");
        if (!listing) {
            return;
        }
        const { settings, source, listed, speakers, server } = listing;
        try {
            for (const { room, containerId } of listed) {
                await this.queues.serialize(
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
        await this.upkeep.run(serverId, listing.containers, settings.trustFiles);
    }

    /** The first turn of a pass: every room's row, created, moved or renamed to match the listing. */
    private async listServer(serverId: string): Promise<ServerListing | undefined> {
        const { server, settings } = await this.accountOf(serverId);
        const missing = missingCredential(settings);
        if (missing) {
            this.unconfigured.warn(serverId, `${server.title} is not configured yet: ${missing}; skipping`);
            return undefined;
        }
        this.unconfigured.clear(serverId);

        const source = this.connect(settings);
        try {
            const rooms = await source.listRooms();
            const { sections, existing } = await mirroredRooms(this.deps, serverId);

            /** Everybody who said something in this pass, so their faces can be fetched once at the end. */
            const speakers = new Set<string>();
            const listed: { room: ChatRoom; containerId: string }[] = [];
            const containers: Container[] = [];
            // Every room's row first, and its messages after. The row carries what the rail sorts by,
            // and it used to be written room by room between message reads — so one room's read
            // failing ended the pass there, and every room after it kept a stale `lastAt` and sat in
            // the wrong place in the rail until some later pass happened to get further.
            for (const room of rooms) {
                const section = await ensureSection(this.deps, serverId, groupOf(room), sections);
                const container = await ensureRoom(this.deps, room, section, existing.get(room.id));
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
            if (!(await writeRoom(this.deps, source, room, held, history, at, speakers, server))) {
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
     * The newest page of every room that has none yet, fetched behind the pass (ADR 0069).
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
            void inLine(this.firstPageLine, serverId, () =>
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
            const collected = await collect(source, room, settings, options);
            if (collected.cancelled) {
                // Nothing has been discarded yet, so the room is exactly as it was.
                return { added: 0, reachedStart: false, cancelled: true };
            }
            const report = await this.queues.serialize(
                serverId,
                async () => {
                    const current = await this.deps.client.getContainer(roomContainerId);
                    if (how.unopenedOnly && textAt(current, "lastSync")) {
                        return undefined;
                    }
                    return writeImport(this.deps, source, current, room, settings, options, collected, {
                        markBefore: textAt(container, "lastSync"),
                        arrivedBefore,
                        arrivals: this.arrivals,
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
        const { settings } = await this.accountOf(serverId);
        // Only "gone" is an answer here; any other failure is the import's, and its caller's to report.
        const container = await this.deps.client.findContainer(roomContainerId);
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
     *
     * `scope` is what the container the platform checked may reach ({@link scopeOf}): a room outside
     * it is refused, and so is a message the server says is in another room than `roomId` — the
     * locator is the caller's, and the room it names is where the message is filed (H3).
     */
    async storeOne(serverId: string, roomId: string, messageId: string, scope: RoomScope): Promise<string | undefined> {
        return this.queues.serialize(serverId, () => this.fetchAndStore(serverId, roomId, messageId, scope));
    }

    /**
     * The container of the room `roomId`, made from the listing when no pass has reached it yet;
     * undefined when the account is not in that room. Throws for a room outside `scope`.
     */
    private async roomInScope(
        source: ChatSource,
        serverId: string,
        roomId: string,
        scope: RoomScope
    ): Promise<Container | undefined> {
        const refuse = () => new Error("A message can only be filed in the room it was searched from");
        if (scope.roomId !== undefined && scope.roomId !== roomId) {
            throw refuse();
        }
        const { room, sections } = await findRoom(this.deps, serverId, roomId);
        if (room) {
            if (!inScope(scope, roomId, textAt(room, "group") as RoomGroup | undefined)) {
                throw refuse();
            }
            return room;
        }
        // A room this account is in that no listing pass has reached yet. Creating it here is the same
        // operation the pass would do, and skipping it would mean a hit that can be found and never opened.
        const listed = (await source.listRooms()).find((candidate) => candidate.id === roomId);
        if (!listed) {
            return undefined;
        }
        if (!inScope(scope, roomId, groupOf(listed))) {
            throw refuse();
        }
        const section = await ensureSection(this.deps, serverId, groupOf(listed), sections);
        return ensureRoom(this.deps, listed, section, undefined);
    }

    private async fetchAndStore(
        serverId: string,
        roomId: string,
        messageId: string,
        scope: RoomScope
    ): Promise<string | undefined> {
        const { settings } = await this.accountOf(serverId);
        const source = this.connect(settings);
        try {
            const container = await this.roomInScope(source, serverId, roomId, scope);
            if (!container) {
                return undefined;
            }
            const stored = await storedMessages(this.deps, container.id, { ids: [messageId] });
            const already = stored.get(messageId);
            if (already) {
                return already.id;
            }
            // In the room it is to be filed in, or not at all: undefined for one in any other room.
            const message = await source.fetchMessage(messageId, roomId);
            if (!message) {
                return undefined;
            }
            const created = await storeMessage(
                this.deps,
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
}
