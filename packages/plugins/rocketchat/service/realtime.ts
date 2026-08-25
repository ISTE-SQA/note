import type { Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import { DdpConnection, type DdpEvent, type DdpSocketFactory } from "./ddp.js";
import { RocketChatSource } from "./rocketchat.js";
import { missingCredential, readSettings, type ChatAccountSettings } from "./source.js";

/**
 * One realtime socket per mirrored server, and what an event on it turns into (ADR 0069).
 *
 * `ddp.ts` knows the protocol; this knows the tree. It walks the `rocketchat-server` containers,
 * keeps a connection open per configured account, and turns the stream of frames into the two calls
 * the mirror understands: "this room changed, go and read it" and "you were disconnected, reconcile".
 *
 * **Events are coalesced per room.** A person typing three messages in five seconds is three frames,
 * and three targeted syncs would be three requests for what one request would have fetched. A short
 * window after the first event collects the rest — long enough to fold a burst, short enough that
 * nobody watching the room notices it.
 */

export interface RealtimeDeps {
    client: PluginServiceClient;
    logger: Logger;
    /** Read one room, because something happened in it. `unread` is what the event said, if it said. */
    onRoom: (serverId: string, roomId: string, hints: { unread?: number }) => Promise<void>;
    /** Reconcile a whole server: the first connection, and every reconnection after a gap. */
    onResumed: (serverId: string) => Promise<void>;
    /** Injected in tests, where there is no server to open a socket to. */
    socket?: DdpSocketFactory;
    /** Injected in tests, for the same reason: signing in is an HTTP request to somebody's server. */
    session?: (settings: ChatAccountSettings) => Promise<{ userId: string; token: string }>;
    /** How long a room's events are collected before it is read. */
    coalesceMs?: number;
}

interface Live {
    /** What the connection was built from. A credential edited in the account dialog rebuilds it. */
    fingerprint: string;
    connection: DdpConnection;
}

/** Everything that decides *which* server and *whose* session, and nothing that does not. */
function fingerprintOf(settings: ChatAccountSettings): string {
    return [settings.url, settings.auth, settings.username, settings.password, settings.token].join(" ");
}

export class ChatRealtime {
    private readonly live = new Map<string, Live>();
    /** Coalescing windows, one per room, with whatever the events inside them have said. */
    private readonly pending = new Map<string, { timer: ReturnType<typeof setTimeout>; unread?: number }>();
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

    stop(): void {
        this.stopped = true;
        for (const { timer } of this.pending.values()) {
            clearTimeout(timer);
        }
        this.pending.clear();
        for (const entry of this.live.values()) {
            entry.connection.stop();
        }
        this.live.clear();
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
        const connection = new DdpConnection({
            url: settings.url,
            logger: this.deps.logger,
            session: () => session(settings),
            onEvent: (event) => this.onEvent(server.id, event),
            onResumed: () => {
                this.deps.logger.info(`realtime: connected to ${server.title}`);
                void this.deps.onResumed(server.id).catch((error: unknown) => {
                    this.deps.logger.warn(`could not reconcile ${server.title} after connecting`, error);
                });
            },
            ...(this.deps.socket ? { socket: this.deps.socket } : {})
        });
        this.live.set(server.id, { fingerprint, connection });
        void connection.run();
    }

    private onEvent(serverId: string, event: DdpEvent): void {
        if (this.stopped) {
            return;
        }
        const key = `${serverId} ${event.roomId}`;
        const unread = event.kind === "subscription" ? event.unread : undefined;
        const pending = this.pending.get(key);
        if (pending) {
            // The window is not extended by later events — a busy room would never be read at all if
            // it were. What arrives inside it only adds to what the read will be told.
            if (unread !== undefined) {
                pending.unread = unread;
            }
            return;
        }
        const timer = setTimeout(() => {
            const entry = this.pending.get(key);
            this.pending.delete(key);
            void this.deps
                .onRoom(serverId, event.roomId, entry?.unread === undefined ? {} : { unread: entry.unread })
                .catch((error: unknown) => {
                    this.deps.logger.warn(`could not read ${event.roomId} after a realtime event`, error);
                });
        }, this.deps.coalesceMs ?? 400);
        this.pending.set(key, { timer, ...(unread === undefined ? {} : { unread }) });
    }
}
