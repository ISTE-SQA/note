import { WebSocketServer, WebSocket, type RawData } from "ws";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { VerifiedAgent } from "../tls/verify.js";
import {
    decodeBinaryFrame,
    encodeBinaryFrame,
    encodeVersion,
    decodeVersion,
    launchReadSchema,
    type ClientMessage,
    type DocKind,
    type LaunchRead,
    type ReadChanged,
    type SyncBlobs,
    type SyncContainers,
    type SocketOp,
    type SocketRate,
    wsCloseCodes
} from "@note/protocol";
import type { LocalDocuments } from "./documents.js";
import type { Logger } from "../logger.js";
import { isOfflineToken, type Session } from "../session.js";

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

/**
 * Noticing that the socket to the server has stopped working.
 *
 * **The window cannot notice this, and that is the whole problem.** The browser client grew a
 * heartbeat for exactly this reason — a socket whose network has gone does not fire `close`, it sits
 * in `OPEN` until TCP gives up — and in the desktop app that lesson landed on the wrong socket. The
 * window's socket ends *here*, in this process, on loopback, and stays cheerfully open no matter what
 * has happened to the network. The socket that can actually die is this one, and until now it had no
 * heartbeat, no deadline on connecting, and only a `close` event to schedule the next attempt.
 *
 * So a network cut at the network layer left an upstream in `OPEN` for ever. Nothing closed, so
 * nothing retried, and `connectUpstream` refuses to make a second one while the first exists: the app
 * stopped syncing permanently and said nothing, while the window showed an open socket and — once the
 * HTTP probe got through again — a green dot. Reported as "even after waiting for 2min it does not
 * reconnect automatically", and as a pseudo-online mode. Quitting and reopening fixed it, because
 * that is the only thing that ever built a new socket.
 *
 * Armed once and disarmed by **any** inbound frame, for the reason the client's version records: what
 * is being measured is silence, not the fate of one particular ping.
 */
const heartbeatMs = 5_000;
const pongTimeoutMs = 5_000;
/**
 * And how long one attempt may take before it is abandoned.
 *
 * A connection into a black hole never opens and never fails — it sits in `CONNECTING` for as long as
 * the operating system allows, holding the one upstream slot, so the retry ladder stops after a single
 * rung and does so invisibly.
 */
const openTimeoutMs = 10_000;
/**
 * The floor under {@link SyncGateway.serverAnswered}, so HTTP traffic cannot become a retry storm.
 *
 * Short, because the shell's probe is what usually carries the proof and it comes round every four
 * seconds — so this is not the thing setting the pace, it is only the thing stopping a busy window
 * from setting one. It was five seconds, which added itself to the probe's interval and made coming
 * back take twice as long as it needed to.
 */
const nudgeFloorMs = 2_000;
/**
 * How long an attempt may go unwelcomed before an HTTP answer is allowed to replace it.
 *
 * {@link SyncGateway.serverAnswered} used to replace any attempt older than {@link nudgeFloorMs} — two
 * seconds — on the reasoning that an attempt the network has just outlived is stuck. But an attempt is
 * also two seconds old whenever the handshake simply takes two seconds: TLS through a VPN, a server
 * that is busy, or this process being in the middle of a copy. And HTTP answers never stop arriving
 * while a window is open — the shell's probe alone is every four seconds, and a copy's walk is many a
 * second — so each one killed the handshake that was about to succeed and started another, for as
 * long as the app ran. The window said "Reconnecting" with the server answering every request, which
 * is the report this exists for.
 *
 * Half of {@link openTimeoutMs}: long past any handshake that is going somewhere, and still well ahead
 * of the deadline that would have ended a truly stuck one anyway.
 */
const staleAttemptMs = 5_000;
/**
 * How late a deadline may fire before it is taken as this process having been busy, not the server silent.
 *
 * A timer that fires this much after it was due fired because the event loop could not run it — the
 * copy writing, a sweep, a garbage collection — and every frame that arrived meanwhile is still unread
 * in the socket's buffer. Judging the server by a silence this process imposed on itself dropped a
 * working socket at exactly the moment it was busiest, and the next connection asked for the whole
 * push again.
 */
const stallSlackMs = 1_000;
/** How many frames written with no server are kept for it. See {@link SyncGateway.holdForServer}. */
const heldLimit = 50;

/**
 * How long a changed document waits before the windows are told, so that a burst is one notice
 * (ADR 0135). Under the server's own settle (400 ms) — a window should not hear later from its own
 * machine than a browser hears from the server.
 */
const noticeAfterMs = 150;
/** Documents per notice, so a first copy's thousands of snapshots are not one enormous frame. */
const noticeBatch = 500;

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

/** The gateway's clocks, overridable so a test can run them in milliseconds rather than seconds. */
export interface GatewayTiming {
    heartbeatMs: number;
    pongTimeoutMs: number;
    openTimeoutMs: number;
    nudgeFloorMs: number;
    staleAttemptMs: number;
    stallSlackMs: number;
}

const defaultTiming: GatewayTiming = {
    heartbeatMs,
    pongTimeoutMs,
    openTimeoutMs,
    nudgeFloorMs,
    staleAttemptMs,
    stallSlackMs
};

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

interface Downstream {
    socket: WebSocket;
    /** The token the window said hello with, which is what this process signs in upstream with. */
    token: string | undefined;
    /** When this window last offered {@link token}, so the newest credential is the one dialled with. */
    tokenAt: number;
    clientId: string | undefined;
    /** `containerId|kind` for everything this window is watching. */
    subscriptions: Set<string>;
}

const docKey = (containerId: string, kind: DocKind): string => `${containerId}|${kind}`;

/** A container operation this process sends the server on its own socket (ADR 0138). */
export interface UpstreamCall {
    op: SocketOp;
    params?: Record<string, string> | undefined;
    query?: Record<string, string> | undefined;
    body?: unknown;
    ifNoneMatch?: string | undefined;
    idempotencyKey?: string | undefined;
}

/** What the server answered: its status, its JSON as text, and a read's entity tag. */
export interface UpstreamAnswer {
    status: number;
    text?: string | undefined;
    etag?: string | undefined;
    /** What is left of the account's budget, as HTTP's `x-ratelimit-*` headers say it. */
    rate?: SocketRate | undefined;
}

/**
 * No answer was to be had — no server, no connection, or a connection that went away with the call on
 * it. The origin treats it exactly as it treats a `fetch` that could not reach anything.
 */
export class UpstreamUnavailable extends Error {
    constructor(reason: string) {
        super(reason);
        this.name = "UpstreamUnavailable";
    }
}

/** The server ran nothing: an `error` frame answering the call (ADR 0138). */
export class UpstreamRefusal extends Error {
    constructor(
        readonly code: string,
        message: string,
        /** On a `rate_limited` refusal: the budget that refused it, and so when to ask again. */
        readonly rate?: SocketRate
    ) {
        super(message);
        this.name = "UpstreamRefusal";
    }
}

interface UpstreamPending {
    readonly frame: Record<string, unknown> & { id: string };
    sent: boolean;
    /** Told each time a piece of the answer arrives, so a caller's deadline can be on silence. */
    progress?: (() => void) | undefined;
    resolve(answer: UpstreamAnswer): void;
    reject(error: Error): void;
}

/**
 * The peer in the middle (ADR 0042): the windows' sync socket ends here, and this process keeps its
 * own socket to the server, applying what is pushed to the copy before the windows are told.
 */
export class SyncGateway {
    private readonly server: WebSocketServer;
    private readonly windows = new Set<Downstream>();
    private upstream: WebSocket | undefined;
    private upstreamReady = false;
    private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    private pongTimer: ReturnType<typeof setTimeout> | undefined;
    /** When the upstream last sent anything at all. See {@link judged}. */
    private lastInboundAt = 0;
    private openTimer: ReturnType<typeof setTimeout> | undefined;
    /** When the last attempt was started, which is what keeps {@link serverAnswered} from storming. */
    private lastAttemptAt = 0;
    /** Frames that must reach the server, written while there was none. See {@link holdForServer}. */
    private readonly held: string[] = [];
    private retry: ReturnType<typeof setTimeout> | undefined;
    private attempt = 0;
    /** Whether the "no token" state has already been logged. See {@link SyncGateway.connectUpstream}. */
    private saidItHasNoToken = false;
    /** What this process is subscribed to upstream, so a reconnect can re-establish exactly that. */
    private readonly upstreamSubscriptions = new Set<string>();
    /**
     * Subscribes sent upstream on this connection and not yet answered — so that a refusal can be
     * told apart from a refused *update*, which arrives as the same `syncError`. See
     * {@link refusedSubscribe}.
     */
    private readonly awaitingSubscribe = new Set<string>();
    private readonly timing: GatewayTiming;
    /**
     * The pushed batches, applied **one after another**.
     *
     * They were handed to the copy as they arrived with nothing waiting for the one before, so a burst
     * of frames was a burst of concurrent applies interleaving on PGlite's single connection — and each
     * one writes the push's watermark when it is done. A small batch finishing ahead of a large one in
     * front of it wrote a watermark past rows that were not in yet, which a crash turns into a gap the
     * next connection never asks for.
     */
    private applying: Promise<void> = Promise.resolve();
    /**
     * Content documents that changed on this machine since the windows were last told (ADR 0135).
     * Sent as one frame {@link noticeAfterMs} after the first, so a burst — a first copy's snapshots,
     * somebody typing — is a handful of frames rather than one per update.
     */
    private readonly changedDocuments = new Set<string>();
    /**
     * Container operations on their way to the server, by id (ADR 0138). See {@link request}.
     *
     * Held until the socket is welcomed, and broken — not kept — when it goes: the caller is the
     * origin, which already knows what to do with a server that could not be reached, and a write
     * whose socket died under it is the same unknown it was over HTTP.
     */
    private readonly calls = new Map<string, UpstreamPending>();
    private readonly callPieces = new Map<string, string[]>();
    private noticeTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(private readonly options: GatewayOptions) {
        this.timing = { ...defaultTiming, ...options.timing };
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
        this.options.documents.onChanged((containerId) => this.documentChanged(containerId));
        this.options.documents.onEdited((containerId, kind, payload) => {
            this.subscribeUpstream(containerId, kind);
            const frame = encodeBinaryFrame({ channel: "sync", type: "update", containerId, kind }, payload);
            this.toUpstream(frame, true);
            this.toWindows(frame, true);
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
        /*
         * **The newest credential, not the first window's.** Windows are kept in the order they
         * connected, and the first one is very often the hidden window a closed app keeps for
         * notifications — whose shell has no reason to refresh a token nobody is using. So a fresh
         * token another window had just sent was passed over for an expired one, the server refused
         * it, and the `reauth` that followed looked like no change at all to the window that sent it.
         */
        let newest: Downstream | undefined;
        for (const window of this.windows) {
            if (window.token && !isOfflineToken(window.token) && (!newest || window.tokenAt >= newest.tokenAt)) {
                newest = window;
            }
        }
        return newest?.token;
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
        this.server.handleUpgrade(request, socket, head, (ws) => this.accept(ws));
    }

    close(): void {
        clearTimeout(this.noticeTimer);
        this.noticeTimer = undefined;
        clearTimeout(this.retry);
        this.stopHeartbeat();
        clearTimeout(this.openTimer);
        this.openTimer = undefined;
        this.upstream?.close();
        this.upstream = undefined;
        for (const window of this.windows) {
            window.socket.close();
        }
        this.windows.clear();
        this.server.close();
    }

    // --- the window side --------------------------------------------------------------------------

    private accept(socket: WebSocket): void {
        const window: Downstream = {
            socket,
            token: undefined,
            tokenAt: 0,
            clientId: undefined,
            subscriptions: new Set()
        };
        this.windows.add(window);
        socket.binaryType = "nodebuffer";

        socket.on("message", (data: RawData, isBinary: boolean) => {
            try {
                if (isBinary) {
                    this.fromWindowBinary(window, toBuffer(data));
                } else {
                    this.fromWindowJson(window, JSON.parse(toBuffer(data).toString("utf8")) as ClientMessage);
                }
            } catch (error) {
                this.options.log.warn({ err: error }, "a frame from the window could not be handled");
            }
        });
        socket.on("close", () => {
            this.windows.delete(window);
            if (this.windows.size === 0) {
                // Nothing is watching, but the documents stay resident and stay saved. The upstream
                // socket is kept: a background resync with no window open is the point of this
                // process holding the session at all.
                this.options.log.debug("no window is watching the socket");
            }
        });
        socket.on("error", () => socket.close());
    }

    /**
     * One JSON frame from a window: the frames this process answers itself — hello, ping, reauth,
     * subscriptions, refused writes — and the rest forwarded, or held for a server when it is the
     * agent's.
     */
    private fromWindowJson(window: Downstream, message: ClientMessage): void {
        if (message.channel === "system" && message.type === "hello") {
            this.welcomeWindow(window, message);
            return;
        }

        /*
         * **The window's ping is about the window's socket, and this is the end of it.**
         *
         * It was forwarded upstream, so when there was no upstream no pong came back and the shell
         * concluded — correctly, by its own rule — that a socket which was working perfectly had
         * died. It then dropped it and opened another every six seconds for as long as the server was
         * away, and each new one said hello with a fresh token, which is the *only* reason a stale
         * token upstream ever recovered. An accident holding up two features.
         */
        if (message.channel === "system" && message.type === "ping") {
            window.socket.send(JSON.stringify({ channel: "system", type: "pong" }));
            return;
        }

        /*
         * A fresh credential, which is the thing this process cannot get for itself.
         *
         * The token it signs in upstream with is whatever a window last said hello with, and an
         * access token is good for minutes. So every quarter of an hour the server began closing this
         * app's socket with `4002 Invalid access token` and the retry ladder dialled again with the
         * same dead token — twelve minutes of it in one case, all of it invisible, because the
         * window's own socket ends here and stayed open throughout.
         *
         * `reauthRequired` is the protocol's way of asking, and the shell has always answered it.
         */
        if (message.channel === "system" && message.type === "reauth") {
            this.reauthWindow(window, message);
            return;
        }

        /*
         * **A write does not go over this socket, and saying so is the whole of the handling.**
         *
         * The shell only sends these in a browser (ADR 0138), because in this app a window's `/api`
         * request already ends at this machine's `LocalOrigin` — which applies the write to the copy
         * and queues it in the outbox when there is no server (ADR 0042). Carrying the same
         * write over a socket that ends in this very process, to hand it back to that origin, is a
         * longer path to the same place and one that would need its own copy of the offline write
         * path to get there.
         *
         * So it is refused rather than forwarded, and refused **to the window that asked**. That is
         * the part worth having: everything this method does not recognise is forwarded upstream and
         * comes back through `toWindows`, which is a broadcast — so a forwarded write would have its
         * answer delivered to every open window, resolving whichever promise happened to hold the
         * same id in each of them. A shell that starts sending these one day gets a plain refusal it
         * can fall back from, rather than an answer to somebody else's call.
         */
        if (message.channel === "system" && (message.type === "request" || message.type === "cancel")) {
            if (message.type === "request") {
                window.socket.send(
                    JSON.stringify({
                        channel: "system",
                        type: "error",
                        code: "unsupported",
                        message: "This app writes through its own origin",
                        replyTo: message.id
                    })
                );
            }
            return;
        }

        if (message.channel === "sync" && message.type === "subscribe") {
            this.subscribeWindow(window, message);
            return;
        }

        if (message.channel === "sync" && message.type === "unsubscribe") {
            window.subscriptions.delete(docKey(message.containerId, message.kind));
            // The upstream subscription is deliberately kept: this process is the peer that has to
            // stay current, and a document nobody is looking at is exactly the one whose changes
            // should already be here when somebody looks again.
            return;
        }

        /*
         * **An instruction is not a feed, and this is where that stopped being true.**
         *
         * Everything that is not `sync` is forwarded when there is a server and dropped when there is
         * not — right for presence, wrong for the agent. A prompt is a thing somebody wrote, and the
         * window's own socket cannot protect it here: that socket ends in this process and is open
         * whatever the network is doing, so the shell hands the frame over believing it has been
         * sent. It was then dropped, silently, and the queue that was holding it had already let go.
         *
         * The window's `Connection` queues frames until its socket is welcomed. This is the same peer
         * doing the same thing for the same reason.
         */
        /*
         * **A window's request for the copy is not forwarded.** The shell loads its tree on demand
         * (ADR 0135) and no longer sends one, but a shell cached from before that still might — and
         * forwarded, it would have the server scan the whole workspace onto this socket again. This
         * process asks for the copy itself, once per connection.
         */
        if (message.channel === "sync" && message.type === "containersSince") {
            return;
        }

        if (message.channel === "agent" && !this.upstreamReady) {
            this.holdForServer(JSON.stringify(message));
            return;
        }
        this.toUpstream(JSON.stringify(message));
    }

    /** A window's hello, answered at once from here, and the upstream dialled with its token. */
    private welcomeWindow(window: Downstream, message: Extract<ClientMessage, { type: "hello" }>): void {
        window.token = message.accessToken;
        window.tokenAt = Date.now();
        window.clientId = message.clientId;
        // Answered here rather than waited for. Upstream may be minutes away and the shell will
        // not send a single frame until it has been welcomed — so offline, the socket would hang
        // open and useless, which is the one state this whole design exists to remove.
        window.socket.send(
            JSON.stringify({
                channel: "system",
                type: "welcome",
                userId: message.clientId,
                serverTime: new Date().toISOString(),
                // The last one the server named, not zero. The shell's service worker treats a
                // change in this number as "the plugins moved" and drops its asset cache; a
                // launch that says zero and is then corrected by the upstream welcome makes it
                // do that twice, every time, for nothing.
                pluginRegistryVersion: this.knownRegistryVersion ?? 0
            })
        );
        this.connectUpstream();
    }

    /** A window's fresh credential: passed on when connected, and otherwise the reason to dial again. */
    private reauthWindow(window: Downstream, message: Extract<ClientMessage, { type: "reauth" }>): void {
        const fresh = message.accessToken !== window.token;
        window.token = message.accessToken;
        window.tokenAt = Date.now();
        if (this.upstreamReady) {
            // The server asked for this one; pass it on and leave the socket alone.
            this.toUpstream(JSON.stringify(message));
            return;
        }
        // Only when it is actually a different credential. Dialling again with the token that
        // was just refused is how a rejection becomes a loop.
        if (fresh && !isOfflineToken(message.accessToken)) {
            this.attempt = 0;
            clearTimeout(this.retry);
            this.connectUpstream();
        }
    }

    /**
     * A window's subscription, answered from the document this process holds — snapshot, then
     * `subscribed` — and passed upstream so this peer stays current.
     */
    private subscribeWindow(window: Downstream, message: Extract<ClientMessage, { type: "subscribe" }>): void {
        const { containerId, kind } = message;
        window.subscriptions.add(docKey(containerId, kind));
        const from = message.version ? decodeVersion(message.version) : undefined;
        const payload = this.options.documents.since(containerId, kind, from);
        const version = this.options.documents.version(containerId, kind);
        // The document this process holds, handed over exactly as the server would hand it over.
        window.socket.send(
            encodeBinaryFrame(
                { channel: "sync", type: "snapshot", containerId, kind, version: encodeVersion(version) },
                payload
            ),
            { binary: true }
        );
        window.socket.send(
            JSON.stringify({
                channel: "sync",
                type: "subscribed",
                containerId,
                kind,
                // What this peer may do with it is the server's decision, and it has not been
                // asked yet. `edit` is what a local copy is for; the server refuses the update
                // when it arrives if it disagrees, and that refusal is what the shell surfaces.
                permission: "edit",
                version: encodeVersion(version)
            })
        );
        this.subscribeUpstream(containerId, kind);
    }

    private fromWindowBinary(window: Downstream, data: Buffer): void {
        const frame = decodeBinaryFrame(data);
        if (!frame || frame.header.type !== "update") {
            return;
        }
        const { containerId, kind } = frame.header;
        // Applied here **first**, and persisted, before anything is sent anywhere. That order is the
        // durability claim: a crash between this and the send loses nothing, because the send is what
        // gets retried on reconnect.
        //
        // `applyLocal`, not `apply`, and the difference is what survives this process. It marks the
        // document as holding work the server has not acknowledged, so a relaunch can find it — see
        // `documents.unsent()` and the welcome below. Without the mark, an edit made on a train was
        // indistinguishable from one the server sent us the moment the app was closed, and nothing
        // ever offered it upstream again unless somebody happened to reopen that very document.
        this.options.documents.applyLocal(containerId, kind, frame.payload);
        this.toOtherWindows(window, data);
        this.toUpstream(data, true);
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
        // Covers both halves of an attempt that goes nowhere: a connection that never opens, and one
        // that opens and is never welcomed. Disarmed by the welcome, which is the only thing that
        // makes this socket useful.
        clearTimeout(this.openTimer);
        this.armOpenTimer(socket, this.timing.openTimeoutMs);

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
        // Anything at all, not only a pong: what the heartbeat asks is whether this socket still
        // carries traffic, and a frame is a better answer than the one it was going to ask for.
        clearTimeout(this.pongTimer);
        this.pongTimer = undefined;
        this.lastInboundAt = Date.now();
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
        this.awaitingSubscribe.clear();
        this.breakCalls(wasReady ? "the connection to the server closed" : "the server could not be reached");
        if (wasReady) {
            this.options.onChange?.(false);
            // Nothing half-arrived survives a connection (ADR 0103): a file is written whole or
            // not at all, and what was outstanding is asked for again on the next one.
            this.options.blobs?.reset();
        }
        this.stopHeartbeat();
        clearTimeout(this.openTimer);
        this.openTimer = undefined;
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
                this.askWindowsToReauth();
            }
        }
        this.scheduleRetry();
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
            this.awaitingSubscribe.delete(docKey(parsed.containerId, parsed.kind ?? "content"));
        }
        if (parsed.channel === "sync" && parsed.type === "syncError" && parsed.containerId) {
            // Forwarded below as before: the windows holding it are told the same thing.
            this.refusedSubscribe(parsed.containerId, parsed.kind ?? "content", parsed.code);
        }

        if (parsed.channel === "sync" && parsed.type === "subscribed" && parsed.containerId && parsed.version) {
            this.reconcileSubscribed(parsed.containerId, parsed.kind ?? "content", parsed.version);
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
                this.takeContainers(parsed as unknown as SyncContainers, copy);
                return;
            }
        }

        if (this.takenOrRelayed(parsed, raw)) {
            return;
        }

        this.toWindows(raw);
    }

    /**
     * The server's welcome: the connection is up, and everything that was waiting for one goes —
     * subscriptions, the container ask, the launch-read check, the file sweep and held frames.
     */
    private welcomed(): void {
        this.upstreamReady = true;
        this.attempt = 0;
        clearTimeout(this.openTimer);
        this.openTimer = undefined;
        this.startHeartbeat();
        this.options.log.info(
            { handshakeMs: Date.now() - this.lastAttemptAt, sinceLaunchMs: Math.round(process.uptime() * 1000) },
            "connected to the server"
        );
        this.options.onChange?.(true);
        // The container operations that were waiting for this welcome.
        this.sendCalls();
        /*
         * **Everything this machine has that the server may not**, before anything else.
         *
         * The set below is built by windows subscribing, so a process that has just started is
         * watching nothing at all — and a document holding a week of offline typing had no
         * reason to be offered to anybody. Worse for a tree document, which no window ever
         * subscribes to: a move or a deletion made with no server (ADR 0042 writes both there
         * and queues neither) had no path back across a restart.
         *
         * Subscribing is the whole of the fix. The server answers with its version vector and
         * `reconcile` sends the difference, which is the same exchange a reconnection already
         * is; and the mark is cleared the moment that difference turns out to be nothing.
         */
        for (const held of this.options.documents.unsent()) {
            this.upstreamSubscriptions.add(docKey(held.containerId, held.kind));
        }
        // Re-establish everything this process was watching, each with its own version vector.
        for (const key of [...this.upstreamSubscriptions]) {
            const [containerId = "", kind = "content"] = key.split("|") as [string, DocKind];
            this.sendSubscribe(containerId, kind);
        }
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
        this.catchUpOnLaunchReads();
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

    /** A `subscribed` answer that carries the server's version vector, reconciled against this peer. */
    private reconcileSubscribed(containerId: string, kind: DocKind, version: string): void {
        const serverVersion = decodeVersion(version);
        if (serverVersion) {
            // The other half of the reconnect: whatever this peer has that the server does not,
            // in one export. This is where a week of offline edits goes back.
            const missing = this.options.documents.reconcile(containerId, kind, serverVersion);
            if (missing && missing.length > 0) {
                this.options.log.info({ containerId, bytes: missing.length }, "sending work done while disconnected");
                this.toUpstream(
                    encodeBinaryFrame({ channel: "sync", type: "update", containerId, kind }, missing),
                    true
                );
            }
        }
    }

    /** A pushed batch of containers, applied to the copy in order and passed on once it is. */
    private takeContainers(batch: SyncContainers, copy: NonNullable<GatewayOptions["containers"]>): void {
        this.applying = this.applying
            .then(() => copy.apply(batch))
            .catch((error: unknown) => {
                this.options.log.warn({ err: error }, "could not apply a pushed batch of containers");
            });
        /*
         * **Forwarded once it is applied, not before** (ADR 0135).
         *
         * The copy answers a window's reads now, connected or not, so a frame that reached a
         * window ahead of the copy had it re-read the container and get the state from before
         * the change — the race ADR 0103 closed between the row and the nudge, one hop further
         * in. The documents it names are left out: {@link documentChanged} says those, once
         * their updates are here. A frame that named nothing else is not forwarded at all.
         */
        const forwarded = { ...batch, rows: copy.asHeld?.(batch.rows) ?? batch.rows, documents: [] };
        if (
            forwarded.rows.length > 0 ||
            forwarded.removed.length > 0 ||
            (forwarded.unreadable?.length ?? 0) > 0 ||
            !batch.live
        ) {
            this.toWindowsInOrder(JSON.stringify(forwarded));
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
            this.answeredCall(parsed as Parameters<SyncGateway["answeredCall"]>[0])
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
                this.toWindowsOnceRefreshed(["shares"], raw);
                return true;
            }
            // Behind the row it is about, which may still be on its way into the copy (ADR 0103, 0135).
            this.toWindowsInOrder(raw);
            return true;
        }

        // The registry moved, and with it the container types (ADR 0135).
        if (parsed.channel === "system" && parsed.type === "pluginChanged") {
            this.toWindowsOnceRefreshed(["plugins", "containerTypes"], raw);
            return true;
        }
        if (parsed.channel === "notify" && parsed.type === "readChanged") {
            const read = launchReadSchema.safeParse((parsed as { read?: unknown }).read);
            if (read.success) {
                this.toWindowsOnceRefreshed([read.data], raw);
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

    /**
     * **Passes a frame on once the launch reads it names are level in the copy** (ADR 0135), and once
     * the batches ahead of it are applied.
     *
     * The copy answers those reads for the windows now, so a window told first would ask and be
     * given the answer from before the change — the order ADR 0135 set for rows, for these four.
     * Outside {@link applying} on purpose: the refresh is a round trip, and the rows behind this frame
     * have no reason to wait for it.
     */
    private toWindowsOnceRefreshed(reads: LaunchRead[], raw: string): void {
        const refreshed = Promise.all(reads.map((read) => this.options.launchReads?.refresh(read).catch(() => false)));
        void Promise.all([refreshed, this.applying]).then(() => this.toWindows(raw));
    }

    /**
     * **The check on every connection** (ADR 0135): what the launch reads say now, asked as "has this
     * changed?", and a window told of each one that has.
     *
     * Nothing else would tell it. A change made while this machine was away was pushed to nobody,
     * and the copy answers these reads without asking — so without this a workspace saved on the
     * laptop would reach the phone at the next change after it, whenever that was. Conditional, so on
     * the ordinary connection where nothing moved it is four `304`s.
     */
    private catchUpOnLaunchReads(): void {
        const launchReads = this.options.launchReads;
        if (!launchReads) {
            return;
        }
        for (const read of launchReadSchema.options) {
            void launchReads
                .refresh(read)
                .catch(() => false)
                .then((moved) => {
                    if (moved) {
                        this.options.log.info({ read }, "a launch read moved while this machine was away");
                        const frame: ReadChanged = { channel: "notify", type: "readChanged", read };
                        this.toWindowsInOrder(JSON.stringify(frame));
                    }
                });
        }
    }

    /** Sends a frame to the windows after every pushed batch ahead of it has been applied. */
    private toWindowsInOrder(data: string | Uint8Array): void {
        this.applying = this.applying.then(() => this.toWindows(data));
    }

    /** Notes that a content document changed here, and arms the notice. See the constructor. */
    private documentChanged(containerId: string): void {
        this.changedDocuments.add(containerId);
        this.noticeTimer ??= setTimeout(() => this.sendDocumentNotices(), noticeAfterMs);
        this.noticeTimer.unref?.();
    }

    private sendDocumentNotices(): void {
        this.noticeTimer = undefined;
        const ids = [...this.changedDocuments];
        this.changedDocuments.clear();
        for (let start = 0; start < ids.length; start += noticeBatch) {
            const notice: SyncContainers = {
                channel: "sync",
                type: "containers",
                rows: [],
                removed: [],
                documents: ids
                    .slice(start, start + noticeBatch)
                    .map((containerId) => ({ containerId, kind: "content" })),
                references: [],
                watermark: 0,
                complete: true,
                live: true
            };
            this.toWindowsInOrder(JSON.stringify(notice));
        }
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
        this.toWindows(encodeBinaryFrame({ channel: "sync", type: "update", containerId, kind }, frame.payload), true);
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
        this.subscribeUpstream(containerId, kind);
    }

    private subscribeUpstream(containerId: string, kind: DocKind): void {
        const key = docKey(containerId, kind);
        if (this.upstreamSubscriptions.has(key)) {
            return;
        }
        this.upstreamSubscriptions.add(key);
        if (this.upstreamReady) {
            this.sendSubscribe(containerId, kind);
        }
    }

    /**
     * **The server will not open this document for this account**, so this process stops asking.
     *
     * A window's subscribe is answered here, from the copy, and the upstream one is remembered for the
     * life of the process and re-sent on every reconnection. So a document the server refused —
     * `forbidden` for a container that is gone or not this account's, `not_found` — was refused once,
     * and from then on every window that opened it was told "subscribed" by this process, typed into
     * it, and had each update forwarded and answered `rejected: Subscribe before sending updates`.
     * The windows treat `rejected` as transient, so it went on for ever, and a document holding an
     * unsent edit was offered again at every launch (2026-11-06: a chat draft the server had deleted,
     * which kept its room's composer broken for good).
     *
     * Only the answer to a subscribe counts. An *update* can be refused `forbidden` too — a session
     * that may only read, a transcript nobody may rewrite — and the document is no less there for it.
     */
    private refusedSubscribe(containerId: string, kind: DocKind, code: string | undefined): void {
        const key = docKey(containerId, kind);
        if (!this.awaitingSubscribe.delete(key) || (code !== "forbidden" && code !== "not_found")) {
            return;
        }
        this.upstreamSubscriptions.delete(key);
        this.options.log.info({ containerId, kind, code }, "the server will not open this document; letting go of it");
        this.options.onContainerGone?.(containerId);
    }

    private sendSubscribe(containerId: string, kind: DocKind): void {
        this.awaitingSubscribe.add(docKey(containerId, kind));
        this.toUpstream(
            JSON.stringify({
                channel: "sync",
                type: "subscribe",
                containerId,
                kind,
                // What this peer already has, so the server sends the difference rather than the lot.
                version: encodeVersion(this.options.documents.version(containerId, kind))
            })
        );
    }

    /**
     * Ping, and treat silence as a dead socket.
     *
     * The protocol's own `ping`/`pong` rather than the WebSocket ones, and deliberately: a `ws` ping
     * is answered by whatever terminates the connection, which on the way to a forwarded port or a
     * tunnel is not the server. What this needs to know is whether *the platform* is still on the
     * other end, and only a frame it wrote can say so.
     */
    private startHeartbeat(): void {
        this.stopHeartbeat();
        this.heartbeatTimer = setInterval(() => {
            if (this.upstream?.readyState !== WebSocket.OPEN) {
                return;
            }
            this.upstream.send(JSON.stringify({ channel: "system", type: "ping" }));
            // Armed, never re-armed by a ping: a deadline the next ping resets is a deadline that can
            // never fire. Only an inbound frame disarms it. The client's version carries the same
            // note, and for the same reason — it cost a heartbeat that detected nothing.
            if (!this.pongTimer) {
                this.armPongTimer(this.upstream, this.timing.pongTimeoutMs);
            }
        }, this.timing.heartbeatMs);
        this.heartbeatTimer.unref?.();
    }

    /** The heartbeat's deadline. See {@link judged} for why it does not simply fire. */
    private armPongTimer(socket: WebSocket, ms: number): void {
        const armedAt = Date.now();
        this.pongTimer = setTimeout(() => {
            this.judged(socket, armedAt, ms, () => this.pongTimer !== undefined && this.lastInboundAt < armedAt, {
                rearm: (remaining) => this.armPongTimer(socket, remaining),
                expire: () => {
                    this.options.log.warn("no answer from the server socket; treating it as gone");
                    this.abandonUpstream();
                }
            });
        }, ms);
        this.pongTimer.unref?.();
    }

    /** The deadline on an attempt being welcomed. See {@link judged}. */
    private armOpenTimer(socket: WebSocket, ms: number): void {
        const armedAt = Date.now();
        this.openTimer = setTimeout(() => {
            this.judged(socket, armedAt, ms, () => !this.upstreamReady, {
                rearm: (remaining) => this.armOpenTimer(socket, remaining),
                expire: () => {
                    this.options.log.warn(
                        { waitedMs: Date.now() - armedAt },
                        "the server never welcomed this app; giving up on the socket"
                    );
                    this.abandonUpstream();
                }
            });
        }, ms);
        this.openTimer.unref?.();
    }

    /**
     * A deadline on the server, judged on time **this process could have listened**.
     *
     * Two things stand between a timer firing and a verdict, and each was a working socket dropped:
     *
     * - **The timer fired late.** The event loop was busy — a copy writing, a sweep — so the timer
     *   could not run on time, and neither could the socket be read: whatever the server said is
     *   still in the buffer. A deadline that fired more than {@link GatewayTiming.stallSlackMs} late
     *   is started again for the whole of its length, because the silence it measured was ours.
     * - **The answer is waiting to be read.** Timers run before the poll phase, so even an on-time
     *   timer can fire with a frame sitting unread. The verdict waits one `setImmediate` — after the
     *   poll phase — and is dropped if anything arrived.
     */
    private judged(
        socket: WebSocket,
        armedAt: number,
        ms: number,
        stillSilent: () => boolean,
        then: { rearm(ms: number): void; expire(): void }
    ): void {
        if (this.upstream !== socket) {
            return;
        }
        const late = Date.now() - armedAt - ms;
        if (late > this.timing.stallSlackMs) {
            this.options.log.debug(
                { lateMs: late },
                "a socket deadline fired late; this process was busy, waiting again"
            );
            then.rearm(ms);
            return;
        }
        setImmediate(() => {
            if (this.upstream === socket && stillSilent()) {
                then.expire();
            }
        });
    }

    private stopHeartbeat(): void {
        clearInterval(this.heartbeatTimer);
        clearTimeout(this.pongTimer);
        this.heartbeatTimer = undefined;
        this.pongTimer = undefined;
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
        this.awaitingSubscribe.clear();
        this.breakCalls("the connection to the server stopped answering");
        if (wasReady) {
            this.options.onChange?.(false);
            this.options.blobs?.reset();
        }
        this.stopHeartbeat();
        clearTimeout(this.openTimer);
        this.openTimer = undefined;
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
        if (signal?.aborted) {
            return Promise.reject(new DOMException("Aborted", "AbortError"));
        }
        if (!this.options.session.serverUrl() || this.heldBack) {
            return Promise.reject(new UpstreamUnavailable("there is no server to ask"));
        }
        const id = randomUUID();
        const frame = {
            channel: "system",
            type: "request",
            id,
            op: call.op,
            ...(call.params && { params: call.params }),
            ...(call.query && { query: call.query }),
            ...(call.body !== undefined && { body: call.body }),
            ...(call.ifNoneMatch && { ifNoneMatch: call.ifNoneMatch }),
            ...(call.idempotencyKey && { idempotencyKey: call.idempotencyKey })
        };
        return new Promise<UpstreamAnswer>((resolve, reject) => {
            const settle = (finish: () => void) => {
                this.calls.delete(id);
                this.callPieces.delete(id);
                signal?.removeEventListener("abort", onAbort);
                finish();
            };
            const onAbort = () => {
                if (this.calls.get(id)?.sent) {
                    this.upstream?.send(JSON.stringify({ channel: "system", type: "cancel", id }));
                }
                settle(() => reject(new DOMException("Aborted", "AbortError")));
            };
            this.calls.set(id, {
                frame,
                sent: false,
                progress,
                resolve: (answer) => settle(() => resolve(answer)),
                reject: (error) => settle(() => reject(error))
            });
            signal?.addEventListener("abort", onAbort, { once: true });
            if (this.upstreamReady) {
                this.sendCalls();
            } else if (!this.upstream) {
                /*
                 * **No connection and none being made: unreachable, now** — as a `fetch` with no
                 * network fails at once. The origin answers from the copy and the outbox keeps a
                 * write, and the socket comes back on its own schedule, or sooner when the window's
                 * probe reaches the server (`serverAnswered`).
                 *
                 * This first nudged a connection instead, which reset the backoff on every call a
                 * window made while offline and kept the app forever "connecting" rather than
                 * offline: the window took 34 s to say so where it had taken under 20.
                 */
                this.calls.get(id)?.reject(new UpstreamUnavailable("there is no connection to the server"));
            }
        });
    }

    private sendCalls(): void {
        const socket = this.upstream;
        if (!socket || !this.upstreamReady || socket.readyState !== WebSocket.OPEN) {
            return;
        }
        for (const pending of this.calls.values()) {
            if (!pending.sent) {
                pending.sent = true;
                socket.send(JSON.stringify(pending.frame));
            }
        }
    }

    /** Every call on a socket that has gone, or waiting on an attempt that failed, is told so. */
    private breakCalls(reason: string): void {
        this.callPieces.clear();
        for (const pending of [...this.calls.values()]) {
            pending.reject(new UpstreamUnavailable(reason));
        }
    }

    /** An answer addressed to one of {@link calls}, or `false` when it is somebody else's frame. */
    private answeredCall(parsed: {
        type?: string;
        replyTo?: string;
        status?: number;
        body?: unknown;
        text?: string;
        etag?: string;
        code?: string;
        message?: string;
        rate?: SocketRate;
    }): boolean {
        const pending = parsed.replyTo ? this.calls.get(parsed.replyTo) : undefined;
        if (!pending || !parsed.replyTo) {
            return false;
        }
        if (parsed.type === "responsePart") {
            const held = this.callPieces.get(parsed.replyTo) ?? [];
            held.push(parsed.text ?? "");
            this.callPieces.set(parsed.replyTo, held);
            pending.progress?.();
            return true;
        }
        if (parsed.type === "error") {
            pending.reject(new UpstreamRefusal(parsed.code ?? "internal", parsed.message ?? "Refused", parsed.rate));
            return true;
        }
        const text =
            parsed.text !== undefined
                ? (this.callPieces.get(parsed.replyTo) ?? []).join("") + parsed.text
                : parsed.body === undefined
                  ? undefined
                  : JSON.stringify(parsed.body);
        pending.resolve({ status: parsed.status ?? 500, text, etag: parsed.etag, rate: parsed.rate });
        return true;
    }

    /** See {@link hold}. */
    private heldBack = false;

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
            heartbeatRunning: this.heartbeatTimer !== undefined,
            awaitingPong: this.pongTimer !== undefined,
            hasToken: this.token !== undefined,
            windows: this.windows.size,
            subscriptions: this.upstreamSubscriptions.size,
            heldForServer: this.held.length
        };
    }

    /** Asks every window for a current access token, in the protocol's own words. */
    private askWindowsToReauth(): void {
        for (const window of this.windows) {
            window.socket.send(JSON.stringify({ channel: "system", type: "reauthRequired" }));
        }
    }

    private scheduleRetry(): void {
        if (this.windows.size === 0 && this.upstreamSubscriptions.size === 0) {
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

    private toWindows(data: string | Uint8Array, binary = false): void {
        for (const window of this.windows) {
            if (window.socket.readyState === WebSocket.OPEN) {
                window.socket.send(data, { binary });
            }
        }
    }

    private toOtherWindows(from: Downstream, data: Buffer): void {
        for (const window of this.windows) {
            if (window !== from && window.socket.readyState === WebSocket.OPEN) {
                window.socket.send(data, { binary: true });
            }
        }
    }
}

function toBuffer(data: RawData): Buffer {
    if (Buffer.isBuffer(data)) {
        return data;
    }
    return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
}
