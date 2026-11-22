import type { Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { DdpConnection, type DdpEvent, type DdpSocketFactory, type Presence } from "./ddp.js";
import { RocketChatSource } from "./rocketchat.js";
import { messageFromFrame } from "./rocketchat/wire.js";
import { missingCredential, readSettings, type ChatAccountSettings, type ChatMessage } from "./source.js";

/**
 * One realtime socket per mirrored server, and what an event on it turns into (ADR 0069).
 *
 * `ddp.ts` knows the protocol; this knows the tree. It walks the `rocketchat-server` containers,
 * keeps a connection open per configured account, and turns the stream of frames into the calls the
 * mirror understands: "this room changed, go and read it", "this person's status changed" and "you
 * were disconnected, reconcile".
 *
 * **A message frame is written at once** (ADR 0069). It carries the message, so the mirror stores it
 * without asking RocketChat for it and without waiting: the frame is parsed by the same reader a REST
 * answer is, and written by the same loop.
 *
 * **Everything else about a room is coalesced, and read only if nothing explains it.** A new message
 * also moves the room (`rooms-changed`) and its unread count (`subscriptions-changed`), in either order
 * around the message frame. Those frames still write what they say — the rail's order, the badge —
 * but they only cost a read of the room when no message frame for it came near them: a deleted
 * message is the case that needs one, because a deletion is not on the message stream at all.
 *
 * **The socket is also how this account looks to everybody else.** RocketChat counts every signed-in
 * socket as a place the person is, so this one alone kept the account "online" around the clock,
 * whether anybody had Note open or not. It now says what the browsers say: `online` while one of them
 * reports somebody at the keyboard (`setActive`), `away` otherwise. Not `offline` — that would mean
 * closing the socket, and with it the messages that arrive while nobody is looking.
 */

export interface RealtimeDeps {
    client: PluginServiceClient;
    logger: Logger;
    /**
     * Something happened in one room. The hints are what the events said, if they said; `read` is
     * whether RocketChat has to be asked what, because no message frame explained it.
     */
    onRoom: (serverId: string, roomId: string, hints: RoomHints, read: boolean) => Promise<void>;
    /** Messages a frame carried whole, to be written as they are (ADR 0069). */
    onMessages: (serverId: string, roomId: string, messages: ChatMessage[]) => Promise<void>;
    /** Reconcile a whole server: the first connection, and every reconnection after a gap. */
    onResumed: (serverId: string) => Promise<void>;
    /** Somebody on the server changed status. Optional: a test about rooms has no people. */
    onPresence?: (serverId: string, username: string, status: string) => Promise<void>;
    /** Injected in tests, where there is no server to open a socket to. */
    socket?: DdpSocketFactory;
    /** Injected in tests, for the same reason: signing in is an HTTP request to somebody's server. */
    session?: (settings: ChatAccountSettings) => Promise<{ userId: string; token: string; username?: string }>;
    /** How long a room's events are collected before they are written, and it is read if it must be. */
    coalesceMs?: number;
    /** How long one "somebody is here" from a browser counts for. Browsers repeat it well inside this. */
    activeForMs?: number;
}

export interface RoomHints {
    unread?: number;
    /** The newest message the events in the window mentioned. */
    lastAt?: string;
    /**
     * That message in one line, and who said it — the room row's second line (`previewFor`).
     *
     * Only ever set beside {@link lastAt}, and only by the path that has the whole message in hand
     * (`writeArrived`). A room frame says a room changed and not what was said in it, so the coalesced
     * hints below never carry one: the read that frame provokes writes the preview from the listing.
     */
    lastText?: string;
    lastBy?: string;
}

interface Live {
    /** What the connection was built from. A credential edited in the account dialog rebuilds it. */
    fingerprint: string;
    connection: DdpConnection;
    /** This account's handle, learnt from the session the socket signed in with. Typing is sent as it. */
    username?: string;
}

/** Everything that decides *which* server and *whose* session, and nothing that does not. */
function fingerprintOf(settings: ChatAccountSettings): string {
    return [settings.url, settings.auth, settings.username, settings.password, settings.token].join(" ");
}

/**
 * Two minutes and a half: a browser says it is active once a minute, so one lost request does not
 * flicker the account to away, and a closed laptop is away within the time it takes to notice.
 */
const ACTIVE_FOR_MS = 150_000;

/**
 * One realtime socket per mirrored account, its frames turned into the mirror's calls — a message
 * written at once, everything else about a room coalesced — and the account's presence set from it.
 */
export class ChatRealtime {
    private readonly live = new Map<string, Live>();
    /** Coalescing windows, one per room, with whatever the events inside them have said. */
    private readonly pending = new Map<
        string,
        { timer: ReturnType<typeof setTimeout>; hints: RoomHints; opened: number; read: boolean }
    >();
    /** When a message frame last arrived for each room — what explains a room frame without a read. */
    private readonly lastMessage = new Map<string, number>();
    /**
     * `serverId → client → active until`. Per client because a person has more than one window: the
     * one they walked away from saying "idle" must not make them away while they type in the other.
     */
    private readonly activity = new Map<string, Map<string, number>>();
    /** The moment a server's last active client runs out, so it turns away without being told. */
    private readonly expiries = new Map<string, ReturnType<typeof setTimeout>>();
    private stopped = false;

    constructor(private readonly deps: RealtimeDeps) {}

    /**
     * Opens a socket for every configured server, closes the ones that no longer have a container,
     * and rebuilds the ones whose credential has changed.
     *
     * Called on start and from the same timer as the fallback poll, so a server added while the
     * service is running is connected within one interval without anything having to notify this.
     */
    async reconcile(): Promise<void> {
        if (this.stopped) {
            return;
        }
        const seen = new Set<string>();
        for await (const server of this.deps.client.iterateByType("rocketchat-server")) {
            seen.add(server.id);
            try {
                await this.ensure(server);
            } catch (error) {
                this.deps.logger.warn(`could not open a realtime connection to ${server.title}`, error);
            }
        }
        for (const [serverId, entry] of [...this.live]) {
            if (!seen.has(serverId)) {
                entry.connection.stop();
                this.live.delete(serverId);
            }
        }
    }

    /** Whether this server is being told about its own changes, rather than asked every interval. */
    isLive(serverId: string): boolean {
        return this.live.get(serverId)?.connection.connected ?? false;
    }

    /**
     * A browser saying whether somebody is at it — once a minute while they are, and once when they stop.
     *
     * `client` is the browser's own random id for itself. Only the last word from each counts, and
     * silence counts as "stopped" after {@link ACTIVE_FOR_MS}: a tab that was closed, crashed or lost
     * its network never gets to say so.
     */
    setActive(serverId: string, client: string, active: boolean): Presence {
        const clients = this.activity.get(serverId) ?? new Map<string, number>();
        if (active) {
            clients.set(client, Date.now() + (this.deps.activeForMs ?? ACTIVE_FOR_MS));
        } else {
            clients.delete(client);
        }
        this.activity.set(serverId, clients);
        return this.apply(serverId);
    }

    /** What this account currently looks like on that server, by this end's reckoning. */
    presenceOf(serverId: string): Presence {
        const now = Date.now();
        const clients = this.activity.get(serverId);
        for (const [client, until] of clients ?? []) {
            if (until > now) {
                return "online";
            }
            clients?.delete(client);
        }
        return "away";
    }

    /**
     * Tells the people in a room that this account is typing, or has stopped.
     *
     * RocketChat's own vocabulary, over its own stream: a `user-activity` event on the room, with
     * `tmid` when the box is a thread's. The server checks the account may write in the room before
     * passing it on. `false` when there is no socket to say it on — typing is not worth a queue.
     */
    typing(serverId: string, roomId: string, on: boolean, threadId?: string): boolean {
        const entry = this.live.get(serverId);
        if (!entry?.username) {
            return false;
        }
        return entry.connection.call("stream-notify-room", [
            `${roomId}/user-activity`,
            entry.username,
            on ? ["user-typing"] : [],
            threadId ? { tmid: threadId } : {}
        ]);
    }

    stop(): void {
        this.stopped = true;
        for (const { timer } of this.pending.values()) {
            clearTimeout(timer);
        }
        this.pending.clear();
        for (const timer of this.expiries.values()) {
            clearTimeout(timer);
        }
        this.expiries.clear();
        for (const entry of this.live.values()) {
            entry.connection.stop();
        }
        this.live.clear();
    }

    /** Hands the current answer to the socket, and arranges to ask again when it would change by itself. */
    private apply(serverId: string): Presence {
        const presence = this.presenceOf(serverId);
        this.live.get(serverId)?.connection.setPresence(presence);

        clearTimeout(this.expiries.get(serverId));
        this.expiries.delete(serverId);
        const latest = Math.max(0, ...(this.activity.get(serverId)?.values() ?? []));
        if (presence === "online" && !this.stopped) {
            const timer = setTimeout(() => this.apply(serverId), latest - Date.now() + 50);
            timer.unref?.();
            this.expiries.set(serverId, timer);
        }
        return presence;
    }

    private async ensure(server: Container): Promise<void> {
        const config = (server.config as Record<string, unknown> | null) ?? {};
        const secrets = await this.deps.client.getSecrets(server.id);
        const settings = readSettings(config, secrets);
        if (missingCredential(settings)) {
            // An account half-added in the dialog. The mirror pass says so once per poll already;
            // saying it again here would double every one of those lines.
            return;
        }
        const fingerprint = fingerprintOf(settings);
        const existing = this.live.get(server.id);
        if (existing) {
            if (existing.fingerprint === fingerprint) {
                return;
            }
            existing.connection.stop();
            this.live.delete(server.id);
        }

        // One source per connection, kept for its session alone: it holds the login the socket
        // resumes, and hands the same one back on a reconnect rather than making a second.
        const source = new RocketChatSource(settings);
        const session = this.deps.session ?? (() => source.session());
        const entry: Live = { fingerprint, connection: undefined as unknown as DdpConnection };
        entry.connection = new DdpConnection({
            url: settings.url,
            logger: this.deps.logger,
            session: async () => {
                const signedIn = await session(settings);
                entry.username = signedIn.username || settings.username || entry.username;
                return signedIn;
            },
            onEvent: (event) => this.onEvent(server.id, event),
            onResumed: () => {
                this.deps.logger.info(`realtime: connected to ${server.title}`);
                void this.deps.onResumed(server.id).catch((error: unknown) => {
                    this.deps.logger.warn(`could not reconcile ${server.title} after connecting`, error);
                });
            },
            ...(this.deps.socket ? { socket: this.deps.socket } : {})
        });
        // Before it connects, so the first thing the server hears after the login is the right answer
        // rather than a moment of "online" nobody asked for.
        entry.connection.setPresence(this.presenceOf(server.id));
        this.live.set(server.id, entry);
        void entry.connection.run();
    }

    private onEvent(serverId: string, event: DdpEvent): void {
        if (this.stopped) {
            return;
        }
        if (event.kind === "presence") {
            // Not coalesced: one person's status is one small write, and it is guarded downstream
            // against writing what is already there.
            void this.deps.onPresence?.(serverId, event.username, event.status).catch((error: unknown) => {
                this.deps.logger.warn(`could not record ${event.username}'s status`, error);
            });
            return;
        }
        const key = `${serverId} ${event.roomId}`;
        if (event.kind === "message") {
            const message = messageFromFrame(event.record);
            if (message) {
                this.lastMessage.set(key, Date.now());
                void this.deps.onMessages(serverId, event.roomId, [message]).catch((error: unknown) => {
                    this.deps.logger.warn(`could not store a message that arrived in ${event.roomId}`, error);
                });
                return;
            }
        }
        const said: RoomHints = {
            ...(event.kind === "subscription" && event.unread !== undefined ? { unread: event.unread } : {}),
            ...(event.kind !== "subscription" && event.at ? { lastAt: event.at } : {})
        };
        // An unread count is never a reason to ask what was said: the message frame says that. A room
        // frame is, unless a message frame explains it; a message frame that could not be read always is.
        const read = event.kind !== "subscription";
        const pending = this.pending.get(key);
        if (pending) {
            // The window is not extended by later events — a busy room would never be read at all if
            // it were. What arrives inside it only adds to what the read will be told.
            merge(pending.hints, said);
            pending.read ||= read;
            return;
        }
        const timer = setTimeout(() => {
            const entry = this.pending.get(key);
            this.pending.delete(key);
            if (!entry) {
                return;
            }
            // A message frame on either side of the window — RocketChat sends the room's frame before
            // the message's as often as after — is what happened, and has already been written.
            const explained = (this.lastMessage.get(key) ?? -Infinity) >= entry.opened - EXPLAINS_MS;
            const read = entry.read && !explained;
            void this.deps.onRoom(serverId, event.roomId, entry.hints, read).catch((error: unknown) => {
                this.deps.logger.warn(`could not read ${event.roomId} after a realtime event`, error);
            });
        }, this.deps.coalesceMs ?? 400);
        this.pending.set(key, { timer, hints: said, opened: Date.now(), read });
    }
}

/**
 * How long before a room frame a message frame still explains it. RocketChat sends the two within a
 * few milliseconds of each other; a second is a wide margin, and a room read it wrongly spares is
 * made by the next full pass.
 */
const EXPLAINS_MS = 1_000;

/** The latest unread count wins; the latest *time* wins, whichever order the frames came in. */
function merge(into: RoomHints, said: RoomHints): void {
    if (said.unread !== undefined) {
        into.unread = said.unread;
    }
    if (said.lastAt && (!into.lastAt || said.lastAt > into.lastAt)) {
        into.lastAt = said.lastAt;
    }
}
