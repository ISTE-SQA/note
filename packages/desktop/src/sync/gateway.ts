import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { VerifiedAgent } from "../tls/verify.js";
import {
    decodeBinaryFrame,
    encodeBinaryFrame,
    launchReadSchema,
    type DocKind,
    type LaunchRead,
    type ReadChanged,
    type SyncBlobs,
    type SyncContainers,
    wsCloseCodes
} from "@note/protocol";
import type { LocalDocuments } from "./documents.js";
import type { Logger } from "../logger.js";
import type { Session } from "../session.js";
import { UpstreamCalls, type CallAnswerFrame, type UpstreamAnswer, type UpstreamCall } from "./gateway/calls.js";
import { WindowFeed, type WalkedPage } from "./gateway/feed.js";
import { UpstreamSubscriptions } from "./gateway/subscriptions.js";
import { defaultTiming, type GatewayTiming } from "./gateway/timing.js";
import { UpstreamWatchdog } from "./gateway/watchdog.js";
import { GatewayWindows } from "./gateway/windows.js";
import { toBuffer } from "./gateway/wire.js";

/** The header of one piece of a file, as `frames.ts` describes it. */
type BlobPiece = { blobId: string; containerId: string; contentType: string; last: boolean };

/**
 * The socket, with this process in the middle (ADR 0042).
 *
 * The window opens `/api/ws` as it always has. What answers is **this**, not the server: a peer of its
 * own that holds the documents, persists them, and keeps a second socket open to the real server when
 * there is one. Three peers in a chain — renderer, app, server — which is a thing CRDTs are for.
 *
 * What that buys, and why it is worth terminating a protocol rather than forwarding bytes:
 *
 * - **An edit is durable the moment it reaches this process.** The window can close, the tab can be
 *   released, the machine can be offline for a week; the ops are here and are written down.
 * - **Offline is not a mode.** With no upstream, a subscribe is answered from the local document and
 *   an update is applied to it. The window cannot tell, because there is nothing to tell it.
 * - **Reconnecting is one exchange, not a queue.** On the way back the app subscribes upstream with
 *   its own version vector, is told the server's, and sends the difference. Nothing is replayed from a
 *   list that could be replayed twice.
 *
 * Everything that is not the `sync` channel — presence, notifications, the agent — is forwarded when
 * there is a server and dropped when there is not. None of it is state; all of it is a live feed.
 */

/** How long to wait before trying the server again, and the ceiling on that. */
const baseRetryMs = 1_000;
const maxRetryMs = 30_000;
/** At most how long a `resync` close waits before dialling again, so a server's sockets do not all return at once. */
const resyncJitterMs = 250;
/** How many frames written with no server are kept for it. See {@link SyncGateway.holdForServer}. */
const heldLimit = 50;

/** The fields of a JSON frame from the server that this process reads. */
interface UpstreamFrame {
    channel?: string;
    type?: string;
    containerId?: string;
    kind?: DocKind;
    version?: string;
    pluginRegistryVersion?: number;
    registryVersion?: number;
    code?: string;
}

/** What a gateway is built over: the session, the documents, and the copy's ends of the pushes. */
export interface GatewayOptions {
    session: Session;
    documents: LocalDocuments;
    log: Logger;
    /**
     * Told whenever this peer gains or loses the server, so the window can stop claiming to be
     * connected on the strength of a socket that ends in this process.
     */
    onChange?: (online: boolean) => void;
    /**
     * Told when the server says a container has gone (ADR 0103), so the copy drops it now rather than
     * at the next full pass.
     *
     * The frame passes through here on its way to the window anyway — the main process is the socket
     * (ADR 0002), so this is the only place that sees it without the window having to relay it back.
     * A soft delete is the ordinary case and is the one worth acting on: it is what the sidebar has
     * just stopped showing, and leaving it searchable offline is how the copy came to hold everything
     * anyone had ever deleted.
     */
    onContainerGone?: (containerId: string) => void;
    /**
     * The copy's end of the container push (ADR 0103).
     *
     * Absent on an installation with no local copy — a box with no keyring — in which case this
     * process asks for nothing and the windows are on their own, which is what they already are
     * there. Present, it is the whole container read path: one `containersSince` per connection, and
     * batches applied as they arrive.
     */
    containers?: {
        /** Where the copy stands. `0` means it holds nothing and wants everything. */
        since(): number;
        apply(batch: SyncContainers): Promise<void>;
        /**
         * The rows of a frame as this machine has them — the server's, with what this machine has
         * changed and not yet delivered laid over them (`store/pending-edits.ts`). What the windows are
         * handed, because they keep a store of their own: a frame describing a container before a
         * queued write would otherwise undo that write on screen until the courier delivered it.
         */
        asHeld?(rows: SyncContainers["rows"]): SyncContainers["rows"];
    };
    /**
     * The copy's end of the file push (ADR 0103).
     *
     * Present exactly when {@link GatewayOptions.containers} is, and for the same reason: it is the
     * offline copy's half of the read path, and an installation with no copy has nothing to fill.
     * Its presence is also what asks for the files at all — a browser tab's socket says nothing about
     * blobs and is sent nothing about them.
     */
    blobs?: {
        listings(items: SyncBlobs["items"]): void;
        piece(header: BlobPiece, payload: Uint8Array): void;
        missing(blobId: string, containerId: string): void;
        /** Told when this peer loses the server, so nothing half-arrived is left looking outstanding. */
        reset(): void;
        /**
         * Told when it has one, so it can work out what a previous connection never finished.
         *
         * The read path is asked for once per connection and answers with what has *changed*, so the
         * listings of a container that was already copied are not sent again — and a file that never
         * arrived would go unmentioned for ever. This is what re-derives that from what is on disk.
         */
        sweep(): Promise<void>;
    };
    /**
     * Where the plugin registry's version is kept between launches. See {@link SyncGateway.registryVersion}.
     *
     * The socket is the only thing that is ever told this number, which is why it is held here rather
     * than fetched by whoever needs it — and it has to outlive a launch, or the first question of
     * every session is one whose answer has not changed since the last.
     */
    registryVersion?: { read(): number | undefined; write(version: number): void };
    /**
     * The launch reads the copy answers for its windows (ADR 0135): the plugin registry, the
     * container types, the saved workspaces and the shares.
     *
     * `refresh` asks the server for one and keeps the answer, saying whether it moved. It is called
     * for all four on every welcome — the one moment this machine knows it may have missed a change —
     * and for the ones a pushed frame names, before that frame reaches a window.
     */
    launchReads?: { refresh(read: LaunchRead): Promise<boolean> };
    /** For tests. See {@link GatewayTiming}. */
    timing?: Partial<GatewayTiming>;
}

/**
 * The peer in the middle (ADR 0042): the windows' sync socket ends here, and this process keeps its
 * own socket to the server, applying what is pushed to the copy before the windows are told.
 */
export class SyncGateway {
    private readonly server: WebSocketServer;
    /** The windows' sockets, which end here. See `gateway/windows.ts`. */
    private readonly windows: GatewayWindows;
    private upstream: WebSocket | undefined;
    private upstreamReady = false;
    /** The heartbeat and the open deadline. See `gateway/watchdog.ts`. */
    private readonly watchdog: UpstreamWatchdog;
    /** When the last attempt was started, which is what keeps {@link serverAnswered} from storming. */
    private lastAttemptAt = 0;
    /** Frames that must reach the server, written while there was none. See {@link holdForServer}. */
    private readonly held: string[] = [];
    private retry: ReturnType<typeof setTimeout> | undefined;
    private attempt = 0;
    /** Whether the "no token" state has already been logged. See {@link SyncGateway.connectUpstream}. */
    private saidItHasNoToken = false;
    /** What this process watches upstream. See `gateway/subscriptions.ts`. */
    private readonly subscriptions: UpstreamSubscriptions;
    private readonly timing: GatewayTiming;
    /** What the windows are told, in the order the copy needs. See `gateway/feed.ts`. */
    private readonly feed: WindowFeed;
    /** Container operations on their way to the server, by id (ADR 0138). See {@link request}. */
    private readonly calls: UpstreamCalls;

    constructor(private readonly options: GatewayOptions) {
        this.timing = { ...defaultTiming, ...options.timing };
        this.windows = new GatewayWindows({
            log: options.log,
            documents: options.documents,
            online: () => this.upstreamReady,
            registryVersion: () => this.knownRegistryVersion,
            connect: () => this.connectUpstream(),
            redial: () => this.redial(),
            toUpstream: (data, binary) => this.toUpstream(data, binary),
            holdForServer: (frame) => this.holdForServer(frame),
            subscribeUpstream: (containerId, kind) => this.subscriptions.watch(containerId, kind)
        });
        this.watchdog = new UpstreamWatchdog({
            timing: this.timing,
            log: options.log,
            current: () => this.upstream,
            ready: () => this.upstreamReady,
            abandon: () => this.abandonUpstream()
        });
        this.subscriptions = new UpstreamSubscriptions({
            documents: options.documents,
            log: options.log,
            onContainerGone: options.onContainerGone,
            ready: () => this.upstreamReady,
            toUpstream: (data, binary) => this.toUpstream(data, binary)
        });
        this.feed = new WindowFeed(options, (data, binary) => this.windows.send(data, binary));
        this.calls = new UpstreamCalls({
            reachable: () => Boolean(this.options.session.serverUrl()) && !this.heldBack,
            socket: () => this.upstream,
            ready: () => this.upstreamReady
        });
        this.server = new WebSocketServer({ noServer: true });
        this.knownRegistryVersion = options.registryVersion?.read();
        /*
         * **A change this process makes itself goes out like any other** (ADR 0042).
         *
         * The structural writes mutate a tree document in the main process. Nothing carried them:
         * the only thing that ever sent one was the reconcile after a *subscribe*, and the only
         * thing that subscribes is a reconnection — so a move made while the socket was up (which
         * happens whenever an HTTP write could not be made for any reason other than the network
         * being gone) sat in the copy indefinitely, converging with nobody.
         *
         * Subscribed first, because the platform refuses an update for a document this socket is not
         * watching, and because this peer has to stay current on a document it has just changed.
         */
        /*
         * **A window hears that a document changed once this machine's copy of it has** (ADR 0135).
         *
         * Not when the server says so. A window answers the news by reading the text again, and
         * since ADR 0135 that read is answered here, from the copy — so a notice that overtook the
         * update would have it read the words from before the change and draw them as current.
         * Whoever changed it: an update from upstream, a snapshot the walk fetched, or another window.
         */
        this.options.documents.onChanged((containerId) => this.feed.documentChanged(containerId));
        this.options.documents.onEdited((containerId, kind, payload) => {
            this.subscriptions.watch(containerId, kind);
            const frame = encodeBinaryFrame({ channel: "sync", type: "update", containerId, kind }, payload);
            this.toUpstream(frame, true);
            this.windows.send(frame, true);
        });
    }

    /** Whether there is a live connection to the real server. Read by the offline banner, later. */
    get online(): boolean {
        return this.upstreamReady;
    }

    /**
     * The access token a window said hello with.
     *
     * The socket is the only place one appears in this process — the shell keeps it in memory and
     * sends it in the first frame — and the courier needs one to send what is queued. It is read
     * rather than stored anywhere: when no window has ever connected there is nothing to send with,
     * and waiting is the correct behaviour.
     *
     * A window running on a session this process continued while there was no server holds a token
     * this process invented, which is not one to sign in upstream with. It reads as no token at all,
     * so the socket waits — and the shell asks for a real session within minutes of one being
     * answerable, which is what ends the wait.
     */
    get token(): string | undefined {
        return this.windows.token;
    }

    /**
     * What the server last said the plugin registry is at, or the last thing it said before this
     * launch — which is the same number, unless somebody changed a plugin while this app was closed.
     *
     * Kept across launches on purpose. Starting from "unknown" would mean the first pass of the
     * plugin copy running on every launch to discover that nothing had changed, which is the work
     * this number exists to avoid; and it would mean telling the window's service worker that the
     * registry is `0`, which it reads as a change and answers by dropping its whole asset cache.
     */
    get registryVersion(): number | undefined {
        return this.knownRegistryVersion;
    }

    private knownRegistryVersion: number | undefined;

    private rememberRegistryVersion(version: number | undefined): void {
        if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
            return;
        }
        if (version === this.knownRegistryVersion) {
            return;
        }
        this.knownRegistryVersion = version;
        this.options.registryVersion?.write(version);
        this.options.log.info({ version }, "the plugin registry moved");
    }

    /** Takes over an HTTP upgrade the loopback origin accepted. */
    handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
        this.server.handleUpgrade(request, socket, head, (ws) => this.windows.accept(ws));
    }

    /** Closes the server socket and every window's, and stops every timer. */
    close(): void {
        this.feed.close();
        clearTimeout(this.retry);
        this.watchdog.stop();
        this.upstream?.close();
        this.upstream = undefined;
        this.windows.closeAll();
        this.server.close();
    }

    // --- the server side --------------------------------------------------------------------------

    private connectUpstream(): void {
        if (this.upstream || this.heldBack || !this.options.session.serverUrl()) {
            return;
        }
        const token = this.token;
        if (!token) {
            /*
             * **Said out loud, once per reason it changes.**
             *
             * This returned in silence, and the silence was the whole cost of a bug: an app that
             * started with no server never dialled again, and the only evidence in a log full of
             * detail was the *absence* of `dialling the server`. Nothing says "waiting", so the
             * reading is left to whoever notices which line is not there.
             *
             * Rate-limited to a change of state rather than a rung, because every window hello and
             * every `serverAnswered` comes through here and a line per probe would bury it.
             */
            if (!this.saidItHasNoToken) {
                this.saidItHasNoToken = true;
                this.options.log.info(
                    { windows: this.windows.size },
                    "not dialling: no window has offered a token a server would accept"
                );
            }
            return;
        }
        this.saidItHasNoToken = false;

        this.lastAttemptAt = Date.now();
        this.options.log.info({ attempt: this.attempt }, "dialling the server");
        const url = new URL("/api/ws", this.options.session.serverUrl()!);
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        // `wss:` gets an agent: the one that finishes a certificate check BoringSSL cannot
        // (tls/verify.ts).
        const agent = url.protocol === "wss:" ? new VerifiedAgent() : undefined;
        const socket = new WebSocket(url, agent ? { agent } : undefined);
        socket.binaryType = "nodebuffer";
        this.upstream = socket;
        this.watchdog.armOpen(socket);

        socket.on("open", () => {
            // The token goes in the first frame, never in the URL — the same rule the browser client
            // follows, and for the same reason: a query string ends up in logs.
            socket.send(
                JSON.stringify({
                    channel: "system",
                    type: "hello",
                    accessToken: token,
                    // This installation's own id, not the window's: the peer holding the documents is
                    // this process, and it outlives every window that ever attaches to it.
                    clientId: this.options.session.clientId()
                })
            );
        });

        socket.on("message", (data: RawData, isBinary: boolean) => this.fromUpstream(data, isBinary));

        socket.on("close", (code, reason) => this.upstreamClosed(code, reason));
        socket.on("error", (error) => {
            this.options.log.debug({ err: error }, "the server socket failed");
        });
    }

    /**
     * One frame from the server socket: marks the socket alive, then hands it on by kind; a frame that
     * throws is logged and dropped.
     */
    private fromUpstream(data: RawData, isBinary: boolean): void {
        this.watchdog.heard();
        try {
            if (isBinary) {
                this.fromUpstreamBinary(toBuffer(data));
            } else {
                this.fromUpstreamJson(toBuffer(data).toString("utf8"));
            }
        } catch (error) {
            this.options.log.warn({ err: error }, "a frame from the server could not be handled");
        }
    }

    /** The server socket closed: forget it and what hung on it, say why, and schedule the next dial. */
    private upstreamClosed(code: number, reason: Buffer): void {
        const wasReady = this.upstreamReady;
        this.upstream = undefined;
        this.upstreamReady = false;
        this.subscriptions.lost();
        this.calls.breakAll(wasReady ? "the connection to the server closed" : "the server could not be reached");
        if (wasReady) {
            this.options.onChange?.(false);
            // Nothing half-arrived survives a connection (ADR 0103): a file is written whole or
            // not at all, and what was outstanding is asked for again on the next one.
            this.options.blobs?.reset();
        }
        this.watchdog.stop();
        if (!wasReady) {
            // Closed before it was ever welcomed: the handshake was refused, which is a different
            // problem from a network that went away and must not look like one in the log. A
            // rejected token and a malformed hello both land here.
            this.options.log.warn(
                { code, reason: reason.toString("utf8") },
                "the server closed the socket before welcoming this app"
            );
            // And if it was the credential it refused, ask for a better one. The shell answers
            // this by refreshing its session, which is something no part of this process can do.
            if (code === wsCloseCodes.unauthorized) {
                this.windows.askToReauth();
            }
        }
        if (code === wsCloseCodes.resync) {
            this.resyncSoon();
            return;
        }
        this.scheduleRetry();
    }

    /**
     * The server closed with `resync` (2026-12-14): frames meant for this socket may have been lost on
     * the bus between its instances, and it asks for a reconnect so the catch-up brings them. Dialled
     * in a moment rather than on the backoff's ladder — the server is up and asked for it, so it is
     * not a failure to count — with a little jitter, because every socket it held was closed at once.
     *
     * **No rewind**, unlike a browser tab's (`connection.ts`). The push's mark moves only on catch-up
     * frames, never on a live one (`pushedPosition`), and a catch-up is read from the database, not
     * the bus — so the mark never counts a change whose live frame went missing, and the catch-up on
     * the welcome resumes from before it.
     */
    private resyncSoon(): void {
        if (this.windows.size === 0 && this.subscriptions.size === 0) {
            return;
        }
        this.options.log.info("the server asked this app to reconnect and catch up");
        this.attempt = 0;
        clearTimeout(this.retry);
        this.retry = setTimeout(() => this.connectUpstream(), Math.random() * resyncJitterMs);
        this.retry.unref?.();
    }

    /**
     * One JSON frame from the server: what this process keeps of it — the welcome, a subscription's
     * answer, pushed containers and files, answers to its own calls — and what it passes on to the
     * windows, in the order the copy needs them told.
     */
    private fromUpstreamJson(raw: string): void {
        let parsed: UpstreamFrame;
        try {
            parsed = JSON.parse(raw) as UpstreamFrame;
        } catch {
            return;
        }

        if (parsed.channel === "system" && (parsed.type === "welcome" || parsed.type === "pluginChanged")) {
            // What the plugins are, as a number that only moves when they do. The server announces it
            // on the welcome and again whenever the registry changes, which is what lets the copy of
            // the plugins' code (ADR 0102) ask "is there anything new?" without asking anything.
            this.rememberRegistryVersion(parsed.pluginRegistryVersion ?? parsed.registryVersion);
        }

        if (parsed.channel === "system" && parsed.type === "welcome") {
            this.welcomed();
        }

        if (parsed.channel === "sync" && parsed.type === "subscribed" && parsed.containerId) {
            this.subscriptions.answered(parsed.containerId, parsed.kind ?? "content");
        }
        if (parsed.channel === "sync" && parsed.type === "syncError" && parsed.containerId) {
            // Forwarded below as before: the windows holding it are told the same thing.
            this.subscriptions.refused(parsed.containerId, parsed.kind ?? "content", parsed.code);
        }

        if (parsed.channel === "sync" && parsed.type === "subscribed" && parsed.containerId && parsed.version) {
            this.subscriptions.reconcile(parsed.containerId, parsed.kind ?? "content", parsed.version);
            // Not forwarded: the window was answered when it subscribed, and a second `subscribed`
            // for the same document would have it reconcile against a version vector that is this
            // process's business rather than its own.
            return;
        }

        /*
         * Containers, pushed (ADR 0103). Applied here **and** forwarded on.
         *
         * Applied, because this process holds the copy and a row that reached only the windows is a
         * row that is gone at the next launch. Forwarded, because the windows keep their own
         * in-memory store and reading it is what makes the shell stop re-fetching.
         *
         * Awaited before forwarding would be wrong twice over — it would put a database write on the
         * path of every frame, and a window that has the row before the copy does is not a problem,
         * because the copy is what answers when there is no server and there is one right now.
         */
        if (parsed.channel === "sync" && parsed.type === "containers") {
            const copy = this.options.containers;
            if (copy) {
                this.feed.containers(parsed as unknown as SyncContainers, copy);
                return;
            }
        }

        if (this.takenOrRelayed(parsed, raw)) {
            return;
        }

        this.windows.send(raw);
    }

    /**
     * The server's welcome: the connection is up, and everything that was waiting for one goes —
     * subscriptions, the container ask, the launch-read check, the file sweep and held frames.
     */
    private welcomed(): void {
        this.upstreamReady = true;
        this.attempt = 0;
        this.watchdog.disarmOpen();
        this.watchdog.startHeartbeat();
        this.options.log.info(
            { handshakeMs: Date.now() - this.lastAttemptAt, sinceLaunchMs: Math.round(process.uptime() * 1000) },
            "connected to the server"
        );
        this.options.onChange?.(true);
        // The container operations that were waiting for this welcome.
        this.calls.send();
        this.subscriptions.resubscribe();
        /*
         * **Ask once, and then stop asking** (ADR 0103).
         *
         * One frame per connection is the whole of the container read path now: this machine
         * says where it stands and the server pushes until it is level, then keeps pushing as
         * things change. `since: 0` — a machine holding nothing — is answered from the
         * ACL-scoped scan rather than the feed, and which of the two it is is the server's
         * decision, not this one's.
         *
         * Sent on every welcome, including a reconnection, because a reconnection is exactly when
         * a copy has fallen behind and does not know by how much.
         */
        this.askForContainers();
        this.feed.catchUpOnLaunchReads();
        // And what an earlier connection never finished fetching (ADR 0103). After the frame
        // above rather than instead of it: this connection's own listings are the fresher answer
        // and go on the front of the queue, and this fills in behind them.
        void this.options.blobs?.sweep().catch((error: unknown) => {
            this.options.log.warn({ err: error }, "could not work out which files are still missing");
        });
        // And whatever somebody asked for while there was nobody to ask. After the subscriptions,
        // so that an agent turn opens against a document this peer is already watching.
        const held = this.held.splice(0);
        if (held.length > 0) {
            this.options.log.info({ frames: held.length }, "sending what was written with no server");
            for (const frame of held) {
                this.toUpstream(frame);
            }
        }
    }

    /**
     * The frames with a destination of their own: files for the copy, answers to this process's
     * calls, and changes the windows are told of only once the copy is level. True when handled.
     */
    private takenOrRelayed(parsed: UpstreamFrame, raw: string): boolean {
        if (this.takeBlobFrame(parsed)) {
            return true;
        }

        // An answer to one of this process's own container operations (ADR 0138).
        if (
            parsed.channel === "system" &&
            (parsed.type === "response" || parsed.type === "responsePart" || parsed.type === "error") &&
            this.calls.answered(parsed as CallAnswerFrame)
        ) {
            return true;
        }

        /*
         * An answer addressed to nothing this process asked cannot be meant for any window — none of
         * them may send a request through here — and `toWindows` below would hand it to all of them.
         * Dropped rather than relayed, for the same reason the refusal above exists.
         */
        if (parsed.channel === "system" && (parsed.type === "response" || parsed.type === "responsePart")) {
            this.options.log.warn(
                { replyTo: (parsed as { replyTo?: string }).replyTo },
                "an addressed answer arrived that nothing had asked for"
            );
            return true;
        }

        if (parsed.channel === "system" && parsed.type === "containerChanged" && parsed.containerId) {
            const change = (parsed as { change?: string }).change;
            if (change === "deleted") {
                this.options.onContainerGone?.(parsed.containerId);
            }
            if (change === "aclChanged") {
                // A grant moved, and the shares listing with it: refreshed before any window is told.
                this.feed.onceRefreshed(["shares"], raw);
                return true;
            }
            // Behind the row it is about, which may still be on its way into the copy (ADR 0103, 0135).
            this.feed.inOrder(raw);
            return true;
        }

        // The registry moved, and with it the container types (ADR 0135).
        if (parsed.channel === "system" && parsed.type === "pluginChanged") {
            this.feed.onceRefreshed(["plugins", "containerTypes"], raw);
            return true;
        }
        if (parsed.channel === "notify" && parsed.type === "readChanged") {
            const read = launchReadSchema.safeParse((parsed as { read?: unknown }).read);
            if (read.success) {
                this.feed.onceRefreshed([read.data], raw);
                return true;
            }
        }
        return false;
    }

    /** A frame about files, which is the copy's and is never passed on. True when it was one. */
    private takeBlobFrame(parsed: UpstreamFrame): boolean {
        /*
         * The files those containers hold (ADR 0103). Taken here and **not** forwarded: a listing is
         * for the copy, and a window that wanted one would ask the proxy, which answers it out of what
         * this just wrote down.
         */
        if (parsed.channel === "sync" && parsed.type === "blobs") {
            this.options.blobs?.listings((parsed as unknown as SyncBlobs).items);
            return true;
        }
        if (parsed.channel === "sync" && parsed.type === "blobMissing" && parsed.containerId) {
            const blobId = (parsed as { blobId?: string }).blobId;
            if (blobId) {
                this.options.blobs?.missing(blobId, parsed.containerId);
            }
            return true;
        }
        return false;
    }

    private fromUpstreamBinary(data: Buffer): void {
        const frame = decodeBinaryFrame(data);
        if (!frame) {
            return;
        }
        /*
         * A file, not a document (ADR 0103). It goes to the copy and no further: the windows read
         * bytes through the proxy, from the store this is filling, and a megabyte relayed to four
         * windows that did not ask for it is four megabytes of nothing.
         */
        if (frame.header.type === "blob") {
            this.options.blobs?.piece(frame.header, frame.payload);
            return;
        }
        const { containerId, kind } = frame.header;
        const changed = this.options.documents.apply(containerId, kind, frame.payload);
        if (!changed) {
            // The echo of something this peer sent. Passing it on would be harmless and pointless.
            return;
        }
        // Re-framed as an update: to a window, a change arriving after it subscribed is an update,
        // whether the server called it that or sent a snapshot.
        this.windows.send(
            encodeBinaryFrame({ channel: "sync", type: "update", containerId, kind }, frame.payload),
            true
        );
    }

    /**
     * Asks the server for everything again, from where the copy stands.
     *
     * One frame, and the server decides what it means: a watermark is answered from the feed and
     * `0` from the ACL-scoped scan. It exists for the moment somebody turns "Everything" on while the
     * app is already connected — the read path is asked for **once per connection** (ADR 0103), so
     * without this the files would arrive whenever the socket next happened to be rebuilt.
     *
     * Harmless to call at any time: every batch is an upsert keyed by id, which is the same property
     * that makes a reconnection safe.
     */
    askAgain(): void {
        this.askForContainers();
    }

    /**
     * Asks the server for the copy, from where it stands (ADR 0103).
     *
     * One frame, and the server decides what it means: a watermark is answered from the feed and `0`
     * from the ACL-scoped scan. An installation with no copy asks for nothing.
     */
    private askForContainers(): void {
        const copy = this.options.containers;
        if (!copy || !this.upstreamReady) {
            return;
        }
        this.toUpstream(
            JSON.stringify({
                channel: "sync",
                type: "containersSince",
                since: copy.since(),
                // And what those containers hold (ADR 0103). Only this peer asks for the bytes: a
                // browser tab has a server and fetches a file when it draws one.
                ...(this.options.blobs && { blobs: true })
            })
        );
    }

    /**
     * Asks the server for the bytes of some files (ADR 0103).
     *
     * Answers false when there is no server, which is the whole of the error handling this needs: the
     * copy puts what it asked for back on its queue and the next welcome sends the listings again.
     * Deliberately **not** held for a server the way an edit is — a held write is somebody's work and
     * a held fetch is a request that will be reissued from a fresher listing anyway.
     */
    askForBlobs(items: readonly { blobId: string; containerId: string }[]): boolean {
        if (!this.upstreamReady || items.length === 0) {
            return false;
        }
        // `zstd`: a file the server has compressed comes as it is stored and is kept that way, rather
        // than decompressed there and compressed again here. An older server ignores the field.
        this.toUpstream(JSON.stringify({ channel: "sync", type: "blobFetch", items, encodings: ["zstd"] }));
        return true;
    }

    /**
     * Starts keeping a document in step with the server without any window asking for it.
     *
     * For the restore (ADR 0045): the rows are up, and every document this machine holds has to
     * follow. Subscribing is all it takes — the server answers with its version vector and the
     * reconcile sends it everything it is missing, which for a fresh instance is the whole document.
     */
    adopt(containerId: string, kind: DocKind = "content"): void {
        this.subscriptions.watch(containerId, kind);
    }

    /**
     * Tells the windows what the "Everything" walk copied from the change feed over HTTP (ADR 0103,
     * 0135) — **only while there is no socket**. Answers whether it did.
     *
     * The walk writes rows into the copy and tells nobody, so with the socket down and HTTP up — a
     * proxy that refuses WebSockets, a laptop waking while the socket is on its backoff — an open room
     * or mailbox heard nothing of what the walk brought until the socket came back, which behind such
     * a proxy is never.
     *
     * Not while the socket is up, because then the push has delivered every one of these rows already,
     * live or in its own catch-up, and each relayed row is a nudge that has a plugin view read itself
     * again for nothing. What a page relayed while offline costs is at most once more: the push's
     * catch-up on the next welcome resumes from its own mark (`pushSince`) and sends those rows again,
     * which are upserts, and that is the price `pushSince` already accepts.
     */
    relayWalked(page: WalkedPage): boolean {
        if (this.upstreamReady) {
            return false;
        }
        return this.feed.walked(page, this.options.containers?.asHeld);
    }

    /**
     * Tells the windows these containers left the copy because the server no longer answers for them
     * to this account (ADR 0103), as the `unreadable` it pushes for a move or a withdrawn share it saw.
     *
     * For what the server never pushed: a revoke made while this machine was away, found by the
     * reconnect's sweep, and the rows beneath a changed share that a re-read left out. Sent whether or
     * not the socket is up, because neither case is a frame the server sends.
     */
    relayUnreadable(ids: readonly string[]): void {
        this.feed.unreadable(ids);
    }

    /**
     * Tells the windows the share reconcile found the shares moved (2026-12-14): what it forgot of a
     * withdrawn share as `unreadable`, always, and — **only while there is no socket** — that the
     * Shared section moved, once the copy's answer for it is refreshed. Answers whether it said that.
     *
     * The server says a grant moved with `aclChanged`, which has the shares refreshed before a window
     * hears it (`takenOrRelayed`), and every welcome checks them again (`catchUpOnLaunchReads`). With
     * the socket down neither happens, so a share gained while it was — found by the walk or the sweep
     * over HTTP — never reached an open sidebar, which read the copy's old answer. A withdrawn share's
     * rows are a revoke the server never pushed to this machine either way, as {@link relayUnreadable}.
     */
    relaySharesMoved(forgotten: readonly string[]): boolean {
        if (forgotten.length > 0) {
            this.feed.unreadable(forgotten);
        }
        if (this.upstreamReady) {
            return false;
        }
        const frame: ReadChanged = { channel: "notify", type: "readChanged", read: "shares" };
        this.feed.onceRefreshed(["shares"], JSON.stringify(frame));
        return true;
    }

    /**
     * Give up on the upstream socket without waiting for it to agree.
     *
     * `close()` is a request: it sends a close frame and waits for the peer's, and the peer in this
     * case is on the other side of a network that has gone. `terminate()` is the act. The listeners
     * come off first so that the socket's own `close` does not schedule a second retry beside this
     * one.
     */
    private abandonUpstream(): void {
        const dead = this.upstream;
        const wasReady = this.upstreamReady;
        this.upstream = undefined;
        this.upstreamReady = false;
        this.subscriptions.lost();
        this.calls.breakAll("the connection to the server stopped answering");
        if (wasReady) {
            this.options.onChange?.(false);
            this.options.blobs?.reset();
        }
        this.watchdog.stop();
        dead?.removeAllListeners();
        // Put one back before terminating. `ws` reports a socket killed mid-handshake by *emitting an
        // error*, and an EventEmitter with no error listener throws it into the process instead —
        // which took the whole main process down on the one path this exists for.
        dead?.on("error", () => undefined);
        dead?.terminate();
        this.scheduleRetry();
    }

    /**
     * A container operation, sent to the server on this app's socket and answered by id (ADR 0138).
     *
     * **Where a window's container calls cross the network.** The window still asks this machine's
     * origin over HTTP on loopback — that is what lets the copy answer it and the outbox keep it —
     * and the origin sends what it cannot answer here, rather than opening a request of its own. So
     * the one connection that carries rows, documents and presence carries the operations as well,
     * with one credential and one answer to "is there a server".
     *
     * A call made while the socket is connecting waits for its welcome. One made while there is no
     * socket and no attempt under way fails at once with {@link UpstreamUnavailable}, as a `fetch` with
     * no network does; so does one whose attempt fails, whose socket goes with the call on it, or
     * whose `signal` ends the wait. {@link UpstreamRefusal} is the server having run nothing.
     */
    request(call: UpstreamCall, signal?: AbortSignal, progress?: () => void): Promise<UpstreamAnswer> {
        return this.calls.request(call, signal, progress);
    }

    /** See {@link hold}. */
    private heldBack = false;

    /** Whether {@link hold} has put the connection down: no network for this process, by policy. */
    get heldDown(): boolean {
        return this.heldBack;
    }

    /**
     * Puts the connection to the server down, and keeps it down until released (ADR 0211): the
     * Android app off the screen on a metered connection, where the person has not allowed syncing.
     * The windows stay connected to this process and are answered from the copy, as with no server.
     */
    hold(held: boolean): void {
        if (held === this.heldBack) {
            return;
        }
        this.heldBack = held;
        this.options.log.info({ held }, held ? "holding the socket down" : "the socket may connect again");
        if (held) {
            if (this.upstream) {
                this.abandonUpstream();
            }
            clearTimeout(this.retry);
            return;
        }
        this.attempt = 0;
        this.connectUpstream();
    }

    /**
     * Something reached the server over HTTP, so there is no sense sitting on a backoff.
     *
     * The loopback origin calls this whenever a request comes back from the server itself — which is
     * proof, where a backoff is a guess, and which after a long outage is up to thirty seconds better
     * informed than the timer it replaces. Floored at {@link nudgeFloorMs} so that a server answering
     * HTTP while refusing sockets cannot turn ordinary traffic into a retry storm.
     */
    serverAnswered(): void {
        if (this.upstreamReady || !this.token || Date.now() - this.lastAttemptAt < this.timing.nudgeFloorMs) {
            return;
        }
        if (this.upstream) {
            // An attempt still in progress is left to finish unless it is **stale** — long enough
            // unwelcomed that it is a handshake into a network that was gone when it started, rather
            // than one that is merely slow. See {@link staleAttemptMs} for what replacing it at the
            // two-second floor did.
            if (Date.now() - this.lastAttemptAt < this.timing.staleAttemptMs) {
                return;
            }
            this.abandonUpstream();
        }
        this.redial();
    }

    /** Dials at once, from the bottom of the retry ladder, abandoning any retry already scheduled. */
    private redial(): void {
        this.attempt = 0;
        clearTimeout(this.retry);
        this.connectUpstream();
    }

    /**
     * Keeps a frame that has to reach the server, bounded.
     *
     * Bounded because this is memory in a process that may be offline for a week, and because the
     * thing being kept is a person's typing: fifty of them is far more than anybody produces without
     * noticing that nothing is answering, and dropping the oldest keeps the most recent — which is
     * the one they are still waiting on.
     */
    private holdForServer(frame: string): void {
        this.held.push(frame);
        while (this.held.length > heldLimit) {
            this.held.shift();
            this.options.log.warn("too much was written with no server; the oldest was dropped");
        }
    }

    /** What this peer currently believes about its own socket, for somebody reporting a fault. */
    diagnostics(): Record<string, unknown> {
        const now = Date.now();
        return {
            online: this.upstreamReady,
            socket: this.upstream ? (this.upstreamReady ? "ready" : "connecting") : "none",
            attempt: this.attempt,
            secondsSinceAttempt: this.lastAttemptAt === 0 ? null : Math.round((now - this.lastAttemptAt) / 100) / 10,
            retryPending: this.retry !== undefined,
            heartbeatRunning: this.watchdog.heartbeatRunning,
            awaitingPong: this.watchdog.awaitingPong,
            hasToken: this.token !== undefined,
            windows: this.windows.size,
            subscriptions: this.subscriptions.size,
            heldForServer: this.held.length
        };
    }

    private scheduleRetry(): void {
        if (this.windows.size === 0 && this.subscriptions.size === 0) {
            return;
        }
        this.attempt += 1;
        const backoff = Math.min(baseRetryMs * 2 ** (this.attempt - 1), maxRetryMs);
        // Jittered, like the browser client's: two instances coming back after a deploy must not
        // arrive in lockstep.
        const delay = backoff / 2 + Math.random() * (backoff / 2);
        clearTimeout(this.retry);
        this.retry = setTimeout(() => this.connectUpstream(), delay);
        this.retry.unref?.();
    }

    // --- plumbing ---------------------------------------------------------------------------------

    private toUpstream(data: string | Uint8Array, binary = false): void {
        if (this.upstream?.readyState === WebSocket.OPEN && this.upstreamReady) {
            this.upstream.send(data, { binary });
        }
        // Dropped when there is nowhere to send it, deliberately. A queue of frames would be a
        // snapshot of documents as they were, and the reconcile on reconnect already sends exactly
        // what the server is missing — which is the same outcome without the bookkeeping.
    }
}
