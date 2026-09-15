import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { IncomingMessage } from "node:http";
import type { Agent } from "node:https";
import type { Duplex } from "node:stream";
import { VerifiedAgent } from "../tls/verify.js";
import {
    decodeBinaryFrame,
    encodeBinaryFrame,
    encodeVersion,
    decodeVersion,
    containerSchema,
    type ClientMessage,
    type Container,
    type DocKind,
    type SyncBlobs,
    type SyncContainers,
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
/** How many frames written with no server are kept for it. See {@link SyncGateway.holdForServer}. */
const heldLimit = 50;
/** The protocol's own cap on the `want` hint, repeated here because this merges several windows'. */
const wantCap = 64;
/** Rows per frame when this machine answers a copy itself. The server's own batch size (ADR 0137). */
const localBatch = 200;

export interface GatewayOptions {
    session: Session;
    documents: LocalDocuments;
    log: Logger;
    /**
     * How to reach the server (ADR 0048). `ws` dials with an agent, and this is where the one that
     * goes through the VPN comes from; undefined, here or from `agent()`, means straight out.
     */
    route?: { agent(): Agent | undefined };
    /**
     * Told whenever this peer gains or loses the server, so the window can stop claiming to be
     * connected on the strength of a socket that ends in this process.
     */
    onChange?: (online: boolean) => void;
    /**
     * Told when the server says a container has gone (ADR 0124), so the copy drops it now rather than
     * at the next full pass.
     *
     * The frame passes through here on its way to the window anyway — the main process is the socket
     * (ADR 0039), so this is the only place that sees it without the window having to relay it back.
     * A soft delete is the ordinary case and is the one worth acting on: it is what the sidebar has
     * just stopped showing, and leaving it searchable offline is how the copy came to hold everything
     * anyone had ever deleted.
     */
    onContainerGone?: (containerId: string) => void;
    /**
     * The copy's end of the container push (ADR 0137).
     *
     * Absent on an installation with no local copy — a box with no keyring — in which case this
     * process asks for nothing and the windows are on their own, which is what they already are
     * there. Present, it is the whole container read path: one `containersSince` per connection, and
     * batches applied as they arrive.
     */
    containers?: {
        /** Where the copy stands. `0` means it holds nothing and wants everything. */
        since(): number;
        /**
         * The account this copy belongs to (ADR 0112), when this process can say. Without it a window
         * is never answered out of the copy while connected, and its question goes to the server as
         * it was asked (ADR 0169).
         */
        account?(): string | undefined;
        apply(batch: SyncContainers): Promise<void>;
        /**
         * Every container this machine holds, for answering a window when there is no server.
         *
         * **The half ADR 0141 needs and did not have.** The shell reads containers out of a store of
         * its own now, and the only thing that fills that store is the push — which comes from the
         * server. In a browser that is the whole truth; here it is exactly wrong, because this
         * process is holding the copy the window is meant to be reading. Without this a desktop
         * window reloaded with no server waits for a frame that cannot come and draws an empty tree,
         * on a machine with the whole workspace on its disk.
         *
         * So the same answer ADR 0042 gives a subscribe: the frames the server would have sent, sent
         * from here, with nothing in the window able to tell the difference.
         */
        held?(): Promise<Container[]>;
    };
    /**
     * The copy's end of the file push (ADR 0140).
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
}

interface Downstream {
    socket: WebSocket;
    /** The token the window said hello with, which is what this process signs in upstream with. */
    token: string | undefined;
    clientId: string | undefined;
    /** `containerId|kind` for everything this window is watching. */
    subscriptions: Set<string>;
    /**
     * The copy this window has asked for and not yet been sent (ADR 0137, 0141), if any.
     *
     * A window asks **once per connection** and then waits, which means the one frame carrying that
     * question is the only one there will ever be. It used to be forwarded like anything else — and
     * dropped like anything else when there was no server to forward it to, which is the state this
     * process is in for the first second of every launch: the window is welcomed *locally* and at
     * once, on purpose (see `fromWindowJson`), while the socket to the server is still being dialled.
     *
     * So the shell asked, nothing carried it, and nothing ever asked again. The sidebar drew the
     * handful of rows the request's `want` hint had pulled ahead and stopped, for the life of that
     * window, with no error anywhere.
     */
    wants: { since: number; want: string[] } | undefined;
    /**
     * Whether {@link wants} has already been answered out of this machine's own copy.
     *
     * **The local answer is provisional and the request stays open.** A copy is what this machine
     * holds, which is not what the account can read: a container made on the server a moment ago is
     * in neither. So the window is given the copy so that it can draw something, and the question
     * stays on the list for the server — which is what makes the difference arrive when there is one
     * again. This flag is only so the copy is not sent again on every rung of the retry ladder.
     *
     * **Which kind of answer it was decides whether it may be given again.** `"provisional"` is what
     * a window is sent while a dial is in flight: rows to draw, and no `complete`, because the
     * server is still coming and only it can say that word. `"final"` is what it is sent when there
     * is no server to wait for — the copy is then the whole of the answer available and carries
     * `complete`, or nothing would ever stop waiting. A window answered provisionally by a dial that
     * then fails is answered again, finally, which is the one transition this exists to allow.
     */
    answeredLocally: "provisional" | "final" | undefined;
    /**
     * Frames for this window held back while it is being answered from the copy, in arrival order.
     *
     * Reading the copy is a query, and on a connected machine the server's frames keep arriving while
     * it runs. Sent straight through they would land *before* the rows read from disk, and a row the
     * copy read a moment earlier would then overwrite the newer one the server had just sent. Held
     * and flushed behind the answer, every row a window applies is at least as new as the one before.
     */
    deferred: { data: string | Uint8Array; binary: boolean }[] | undefined;
}

const docKey = (containerId: string, kind: DocKind): string => `${containerId}|${kind}`;

export class SyncGateway {
    private readonly server: WebSocketServer;
    private readonly windows = new Set<Downstream>();
    private upstream: WebSocket | undefined;
    private upstreamReady = false;
    /**
     * The account the server welcomed this process as. A window is answered out of the copy while
     * connected, and asks from the copy's watermark, only when the copy belongs to it (ADR 0169).
     */
    private upstreamUserId: string | undefined;
    private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    private pongTimer: ReturnType<typeof setTimeout> | undefined;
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

    constructor(private readonly options: GatewayOptions) {
        this.server = new WebSocketServer({ noServer: true });
        this.knownRegistryVersion = options.registryVersion?.read();
        /*
         * **A change this process makes itself goes out like any other** (ADR 0046).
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
        return [...this.windows].map((window) => window.token).find((token) => token && !isOfflineToken(token));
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
            clientId: undefined,
            subscriptions: new Set(),
            wants: undefined,
            answeredLocally: undefined,
            deferred: undefined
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

    private fromWindowJson(window: Downstream, message: ClientMessage): void {
        if (message.channel === "system" && message.type === "hello") {
            window.token = message.accessToken;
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
            const fresh = message.accessToken !== window.token;
            window.token = message.accessToken;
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
            return;
        }

        /*
         * **A write does not go over this socket, and saying so is the whole of the handling.**
         *
         * The shell only sends these in a browser (ADR 0138), because in this app a window's `/api`
         * request already ends at this machine's `LocalOrigin` — which applies the write to the copy
         * and queues it in the outbox when there is no server (ADR 0043, 0046). Carrying the same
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
         * **A window's request for the copy is kept until there is somewhere to send it.**
         *
         * The shell asks once per connection and then waits for frames, so this is not a feed and
         * dropping it is not a dropped frame — it is the window's whole read path, gone silently. And
         * it is dropped by default at the one moment it is most likely to be sent: this process
         * welcomes a window *itself*, immediately, so that the socket is useful with no server (see
         * the welcome above), while its own socket to the server is still being dialled. The shell
         * asks in that gap on every cold start.
         *
         * Kept per window rather than in a queue, because a second request from the same window
         * supersedes the first, and because {@link askForContainers} has to see them all at once.
         */
        if (message.channel === "sync" && message.type === "containersSince") {
            window.wants = { since: message.since, want: [...(message.want ?? [])] };
            this.askForContainers();
            return;
        }

        if (message.channel === "agent" && !this.upstreamReady) {
            this.holdForServer(JSON.stringify(message));
            return;
        }
        this.toUpstream(JSON.stringify(message));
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
        if (this.upstream || !this.options.session.serverUrl()) {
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
        // Asked for each time rather than kept: the tunnel comes and goes underneath this, and an
        // agent from a session that has ended dials a port that is no longer listening.
        // Without a tunnel, `wss:` still gets an agent: the one that finishes a certificate check
        // BoringSSL cannot (tls/verify.ts).
        const agent = this.options.route?.agent() ?? (url.protocol === "wss:" ? new VerifiedAgent() : undefined);
        const socket = new WebSocket(url, agent ? { agent } : undefined);
        socket.binaryType = "nodebuffer";
        this.upstream = socket;
        // Covers both halves of an attempt that goes nowhere: a connection that never opens, and one
        // that opens and is never welcomed. Disarmed by the welcome, which is the only thing that
        // makes this socket useful.
        clearTimeout(this.openTimer);
        this.openTimer = setTimeout(() => {
            this.options.log.warn("the server never welcomed this app; giving up on the socket");
            this.abandonUpstream();
        }, openTimeoutMs);
        this.openTimer.unref?.();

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

        socket.on("message", (data: RawData, isBinary: boolean) => {
            // Anything at all, not only a pong: what the heartbeat asks is whether this socket still
            // carries traffic, and a frame is a better answer than the one it was going to ask for.
            clearTimeout(this.pongTimer);
            this.pongTimer = undefined;
            try {
                if (isBinary) {
                    this.fromUpstreamBinary(toBuffer(data));
                } else {
                    this.fromUpstreamJson(toBuffer(data).toString("utf8"));
                }
            } catch (error) {
                this.options.log.warn({ err: error }, "a frame from the server could not be handled");
            }
        });

        socket.on("close", (code, reason) => {
            const wasReady = this.upstreamReady;
            this.upstream = undefined;
            this.upstreamReady = false;
            if (wasReady) {
                this.options.onChange?.(false);
                // Nothing half-arrived survives a connection (ADR 0140): a file is written whole or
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
        });
        socket.on("error", (error) => {
            this.options.log.debug({ err: error }, "the server socket failed");
        });
    }

    private fromUpstreamJson(raw: string): void {
        let parsed: {
            channel?: string;
            type?: string;
            containerId?: string;
            kind?: DocKind;
            version?: string;
            pluginRegistryVersion?: number;
            registryVersion?: number;
        };
        try {
            parsed = JSON.parse(raw) as typeof parsed;
        } catch {
            return;
        }

        if (parsed.channel === "system" && (parsed.type === "welcome" || parsed.type === "pluginChanged")) {
            // What the plugins are, as a number that only moves when they do. The server announces it
            // on the welcome and again whenever the registry changes, which is what lets the copy of
            // the plugins' code (ADR 0105) ask "is there anything new?" without asking anything.
            this.rememberRegistryVersion(parsed.pluginRegistryVersion ?? parsed.registryVersion);
        }

        if (parsed.channel === "system" && parsed.type === "welcome") {
            this.upstreamReady = true;
            this.upstreamUserId = (parsed as { userId?: string }).userId;
            this.attempt = 0;
            clearTimeout(this.openTimer);
            this.openTimer = undefined;
            this.startHeartbeat();
            this.options.log.info("connected to the server");
            this.options.onChange?.(true);
            /*
             * **Everything this machine has that the server may not**, before anything else.
             *
             * The set below is built by windows subscribing, so a process that has just started is
             * watching nothing at all — and a document holding a week of offline typing had no
             * reason to be offered to anybody. Worse for a tree document, which no window ever
             * subscribes to: a move or a deletion made with no server (ADR 0046 writes both there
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
             * **Ask once, and then stop asking** (ADR 0137).
             *
             * One frame per connection is the whole of the container read path now: this machine
             * says where it stands and the server pushes until it is level, then keeps pushing as
             * things change. `since: 0` — a machine holding nothing — is answered from the
             * ACL-scoped scan rather than the feed, and which of the two it is is the server's
             * decision, not this one's.
             *
             * Sent on every welcome, including a reconnection, because a reconnection is exactly when
             * a copy has fallen behind and does not know by how much — and it carries whatever the
             * windows asked for while there was nobody to ask.
             */
            this.askForContainers();
            // And what an earlier connection never finished fetching (ADR 0140). After the frame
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

        if (parsed.channel === "sync" && parsed.type === "subscribed" && parsed.containerId && parsed.version) {
            const kind = parsed.kind ?? "content";
            const serverVersion = decodeVersion(parsed.version);
            if (serverVersion) {
                // The other half of the reconnect: whatever this peer has that the server does not,
                // in one export. This is where a week of offline edits goes back.
                const missing = this.options.documents.reconcile(parsed.containerId, kind, serverVersion);
                if (missing && missing.length > 0) {
                    this.options.log.info(
                        { containerId: parsed.containerId, bytes: missing.length },
                        "sending work done while disconnected"
                    );
                    this.toUpstream(
                        encodeBinaryFrame(
                            { channel: "sync", type: "update", containerId: parsed.containerId, kind },
                            missing
                        ),
                        true
                    );
                }
            }
            // Not forwarded: the window was answered when it subscribed, and a second `subscribed`
            // for the same document would have it reconcile against a version vector that is this
            // process's business rather than its own.
            return;
        }

        /*
         * Containers, pushed (ADR 0137). Applied here **and** forwarded on.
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
            void this.options.containers?.apply(parsed as unknown as SyncContainers).catch((error: unknown) => {
                this.options.log.warn({ err: error }, "could not apply a pushed batch of containers");
            });
        }

        /*
         * The files those containers hold (ADR 0140). Taken here and **not** forwarded: a listing is
         * for the copy, and a window that wanted one would ask the proxy, which answers it out of what
         * this just wrote down.
         */
        if (parsed.channel === "sync" && parsed.type === "blobs") {
            this.options.blobs?.listings((parsed as unknown as SyncBlobs).items);
            return;
        }
        if (parsed.channel === "sync" && parsed.type === "blobMissing" && parsed.containerId) {
            const blobId = (parsed as { blobId?: string }).blobId;
            if (blobId) {
                this.options.blobs?.missing(blobId, parsed.containerId);
            }
            return;
        }

        /*
         * Nothing here asks the server for anything by id, so an answer addressed to one cannot be
         * meant for any window — and `toWindows` below would hand it to all of them. Dropped rather
         * than relayed, for the same reason the refusal above exists.
         */
        if (parsed.channel === "system" && parsed.type === "response") {
            this.options.log.warn(
                { replyTo: (parsed as { replyTo?: string }).replyTo },
                "an addressed answer arrived that nothing had asked for"
            );
            return;
        }

        if (parsed.channel === "system" && parsed.type === "containerChanged" && parsed.containerId) {
            const change = (parsed as { change?: string }).change;
            if (change === "deleted") {
                this.options.onContainerGone?.(parsed.containerId);
            }
        }

        this.toWindows(raw);
    }

    private fromUpstreamBinary(data: Buffer): void {
        const frame = decodeBinaryFrame(data);
        if (!frame) {
            return;
        }
        /*
         * A file, not a document (ADR 0140). It goes to the copy and no further: the windows read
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
     * app is already connected — the read path is asked for **once per connection** (ADR 0137), so
     * without this the files would arrive whenever the socket next happened to be rebuilt.
     *
     * Harmless to call at any time: every batch is an upsert keyed by id, which is the same property
     * that makes a reconnection safe.
     */
    askAgain(): void {
        this.askForContainers();
    }

    /**
     * Asks the server for the copy, **once, from the lowest point anything here is waiting at**.
     *
     * There are two kinds of asker on this one socket and they are at different places: this process,
     * whose watermark says how much of the copy is on disk, and each window, whose store is in memory
     * and starts empty. They cannot both send a frame, because the answers come back on the shared
     * socket with nothing to say which question they answer — and every one of them is relayed to
     * every window. A window at `since: 0` that is handed the *app's* feed answer reads its
     * `complete: true` as "you now hold everything this account can read", with a dozen rows in hand.
     *
     * One frame from the lowest `since` avoids that by construction: a lower watermark is answered
     * with a superset of a higher one, so a single answer is a true answer to every question asked,
     * and `complete` means what it says for all of them.
     */
    private askForContainers(): void {
        const waiting = [...this.windows].filter((window) => window.wants !== undefined);
        if (!this.upstreamReady) {
            /*
             * **Draw from the copy now, and still ask the server.**
             *
             * A window asks in the first milliseconds of a launch — this process welcomes it locally
             * and at once — and at that moment the socket to the server is usually a second away.
             * This used to wait for that handshake to resolve either way, which meant a machine
             * holding a complete copy on disk still drew its sidebar at the speed of the network, on
             * every launch. Two handshakes stand between the shell and the server here (the window's
             * to this process, then this process's upstream, which cannot even start until a window
             * has handed it a token), so that wait is longer than a browser tab's, not shorter.
             *
             * What made it a wait was `complete`, and only `complete`. The rows are safe to send —
             * the shell's skeletons go the moment it has any — while the word that means "this is
             * everything the account can read" is not this machine's to say. So the copy goes out
             * provisionally, without it, and the request stays on the list for the server.
             *
             * A dial that then fails leaves a window holding rows and no `complete`, which would
             * wait for ever: `scheduleRetry` runs this again with no socket in flight, and the
             * `"final"` answer below is what closes it.
             */
            const dialling = this.upstream !== undefined;
            const unanswered = waiting.filter((window) =>
                dialling ? window.answeredLocally === undefined : window.answeredLocally !== "final"
            );
            if (unanswered.length > 0) {
                void this.answerFromCopy(unanswered, dialling);
            }
            return;
        }
        /*
         * **A connected machine draws from its copy too, and asks the server only for what it lacks**
         * (ADR 0169).
         *
         * A window's store is in memory and starts empty, so it asks from `0`; this process's copy is
         * on disk and has a watermark. Asking from the lower of the two was a true question and a
         * ruinous one: `0` is answered by the ACL-scoped scan, so every reload of a window on a
         * connected machine re-downloaded the whole workspace — 22,000 rows, applied to the copy a
         * second time — while the same rows sat on this disk. Offline it drew at once; online it drew
         * at the speed of the scan.
         *
         * So a window is handed the copy, and the question that goes upstream starts where the copy
         * stands. The window then holds exactly what this process holds, and the feed's answer is the
         * difference for both.
         *
         * **Only for the account the copy belongs to.** A copy is opened per account (ADR 0112) and
         * swapped when somebody else signs in, and a window can ask in the gap. Handed another
         * account's copy and a feed from that copy's watermark, it would draw somebody else's rows and
         * never be sent its own. So a copy that does not say it belongs to the account the server just
         * welcomed is not used for a window, and the window's question goes up as it was.
         *
         * **And never as the whole answer.** The copy is written behind the frames that fill it, so a
         * catch-up the server has called `complete` can still be on its way to the disk when a window
         * reads it; a window told `complete` out of that would never be sent the rows it missed. The
         * server's answer from the mark is one feed query, and says the word properly.
         */
        const copy = this.options.containers;
        const mark = copy?.since() ?? 0;
        const account = copy?.account?.();
        const fromCopy =
            copy?.held !== undefined && mark > 0 && account !== undefined && account === this.upstreamUserId;
        const answerNow = fromCopy
            ? waiting.filter((window) => window.answeredLocally === undefined && window.wants!.since < mark)
            : [];
        if (answerNow.length > 0) {
            void this.answerFromCopy(answerNow, true);
        }
        const sinces = [
            ...(copy ? [mark] : []),
            // A window already holding the copy asks from where the copy stands, not from nothing.
            ...waiting.map((window) =>
                fromCopy && window.answeredLocally !== undefined
                    ? Math.max(window.wants!.since, mark)
                    : window.wants!.since
            )
        ];
        if (sinces.length === 0) {
            return;
        }
        // The ids a window says it needs to draw first (ADR 0141). A hint about order, so more of
        // them than the protocol's cap is not an error, it is a longer wait for the ones dropped.
        const want = [...new Set(waiting.flatMap((window) => window.wants!.want))].slice(0, wantCap);
        this.toUpstream(
            JSON.stringify({
                channel: "sync",
                type: "containersSince",
                since: Math.min(...sinces),
                ...(want.length > 0 && { want }),
                // And what those containers hold (ADR 0140). Only this peer asks for the bytes: a
                // browser tab has a server and fetches a file when it draws one.
                ...(this.options.blobs && { blobs: true })
            })
        );
        for (const window of waiting) {
            window.wants = undefined;
            window.answeredLocally = undefined;
        }
    }

    /**
     * Answers a window's request for the copy out of what this machine holds (ADR 0041, 0135, 0141).
     *
     * **Offline is not a mode, and this is the container half of saying so.** A subscribe with no
     * server is answered from the document this process holds; a read with no server is answered
     * from its rows. Until this, the third one — *the whole set*, which is what the shell now draws
     * every level from — had no local answer at all, so a window reloaded on a train waited for a
     * push with nobody to send it and drew nothing.
     *
     * The same frames, in the same batches, carrying the copy's own watermark — so when the server
     * does come back, the welcome's `containersSince` continues from exactly where this left off and
     * the window is sent the difference, not the workspace.
     */
    private async answerFromCopy(waiting: readonly Downstream[], provisional: boolean): Promise<void> {
        const held = this.options.containers?.held;
        if (!held) {
            // No copy on this installation (a box with no keyring). The window is on its own, which
            // is what it already is there.
            return;
        }
        // **`wants` is deliberately left set.** See `Downstream.answeredLocally`: this is what the
        // machine can say, and the question is still one only the server can answer properly.
        for (const window of waiting) {
            window.answeredLocally = provisional ? "provisional" : "final";
            // See `Downstream.deferred`: whatever the server sends while the copy is read goes behind it.
            window.deferred ??= [];
        }
        let rows: Container[];
        try {
            rows = await held.call(this.options.containers);
        } catch (error) {
            this.options.log.warn({ err: error }, "could not read the copy to answer a window");
            this.flushDeferred(waiting);
            return;
        }
        /*
         * **Every row checked against the wire's own schema, one at a time.**
         *
         * These rows come off this machine's disk, and some of them were built here rather than sent
         * by the platform — a container made with no server (ADR 0046) is assembled from whatever the
         * copy could say about its parent. A field the schema refuses makes the *frame* invalid, and
         * a window drops a frame whole: two hundred rows lost because one of them had an `ownerId` of
         * `""`. Checked here, the same fault costs the row it is about and says so.
         */
        const refused: string[] = [];
        const valid = rows.filter((row) => {
            if (containerSchema.safeParse(row).success) {
                return true;
            }
            refused.push(row.id);
            return false;
        });
        if (refused.length > 0) {
            this.options.log.warn(
                { rows: refused.length, first: refused.slice(0, 5) },
                "the copy holds rows the protocol would not carry; they are left out of this answer"
            );
        }
        /*
         * **A provisional answer claims nothing about how current it is.**
         *
         * The window takes the highest watermark it is sent and never goes backwards, and it re-asks
         * from that mark on a reconnect. So a frame that says "the copy's mark" is a claim to hold
         * everything up to it — true of the copy, and not something to assert on the strength of an
         * answer the server is about to supersede. Zero is the honest thing to say here: draw these,
         * and ask for everything again if this connection dies before the real answer lands.
         */
        /*
         * **The top of every tree first**, as the server now sends it (ADR 0169). The table comes back
         * in no useful order, and the sidebar's top level is not whole until its last row has landed:
         * roots, then what is directly inside them, then everything else. Stable, so the rest keeps
         * whatever order the copy had.
         */
        const roots = new Set(valid.filter((row) => row.parentId === null).map((row) => row.id));
        const depth = (row: Container): number => (row.parentId === null ? 0 : roots.has(row.parentId) ? 1 : 2);
        valid.sort((left, right) => depth(left) - depth(right));
        const watermark = provisional ? 0 : (this.options.containers?.since() ?? 0);
        const batches = Math.max(1, Math.ceil(valid.length / localBatch));
        this.options.log.info(
            { rows: valid.length, watermark, provisional },
            "answered a window's copy from this machine"
        );
        for (let index = 0; index < batches; index += 1) {
            const batch = valid.slice(index * localBatch, (index + 1) * localBatch);
            const frame = JSON.stringify({
                channel: "sync",
                type: "containers",
                rows: batch,
                removed: [],
                documents: [],
                references: [],
                watermark,
                /*
                 * **Never on a provisional answer.** `complete` is the shell's word for "you now
                 * hold everything this account can read", and this machine cannot say it: a
                 * container made on the server a moment ago is in no copy. Withholding it is what
                 * makes drawing from the copy safe — the rows land, the sidebar's skeletons go
                 * (`topLevelPending` is satisfied by rows, not by `complete`), and the request is
                 * still open for the server, whose answer says the word properly.
                 */
                complete: provisional ? false : index === batches - 1
            });
            for (const window of waiting) {
                if (window.socket.readyState === WebSocket.OPEN) {
                    window.socket.send(frame);
                }
            }
        }
        this.flushDeferred(waiting);
    }

    /** Sends what was held back for these windows while they were answered from the copy, in order. */
    private flushDeferred(windows: readonly Downstream[]): void {
        for (const window of windows) {
            const deferred = window.deferred ?? [];
            window.deferred = undefined;
            for (const { data, binary } of deferred) {
                if (window.socket.readyState === WebSocket.OPEN) {
                    window.socket.send(data, { binary });
                }
            }
        }
    }

    /**
     * Asks the server for the bytes of some files (ADR 0140).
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
        this.toUpstream(JSON.stringify({ channel: "sync", type: "blobFetch", items }));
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

    private sendSubscribe(containerId: string, kind: DocKind): void {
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
            // Armed, never re-armed: a deadline the next ping resets is a deadline that can never
            // fire. Only an inbound frame disarms it. The client's version carries the same note,
            // and for the same reason — it cost a heartbeat that detected nothing.
            this.pongTimer ??= setTimeout(() => {
                this.options.log.warn("no answer from the server socket; treating it as gone");
                this.abandonUpstream();
            }, pongTimeoutMs);
            this.pongTimer.unref?.();
        }, heartbeatMs);
        this.heartbeatTimer.unref?.();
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
     * Something reached the server over HTTP, so there is no sense sitting on a backoff.
     *
     * The loopback origin calls this whenever a request comes back from the server itself — which is
     * proof, where a backoff is a guess, and which after a long outage is up to thirty seconds better
     * informed than the timer it replaces. Floored at {@link nudgeFloorMs} so that a server answering
     * HTTP while refusing sockets cannot turn ordinary traffic into a retry storm.
     */
    serverAnswered(): void {
        if (this.upstreamReady || !this.token || Date.now() - this.lastAttemptAt < nudgeFloorMs) {
            return;
        }
        // An attempt that has been going for longer than the floor and has not been welcomed is one
        // this answer has just outlived — a handshake into a network that was still gone when it
        // started. It holds the only upstream slot, so it has to go before another can be made.
        if (this.upstream) {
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
        // The dial has resolved, and it resolved into nothing. Whatever was waiting on a copy is now
        // waiting on a server that is not there, and this machine can answer it. See `askForContainers`.
        this.askForContainers();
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
            this.toWindow(window, data, binary);
        }
    }

    private toOtherWindows(from: Downstream, data: Buffer): void {
        for (const window of this.windows) {
            if (window !== from) {
                this.toWindow(window, data, true);
            }
        }
    }

    /** One frame to one window, or behind the copy it is being answered from (`Downstream.deferred`). */
    private toWindow(window: Downstream, data: string | Uint8Array, binary: boolean): void {
        if (window.deferred) {
            window.deferred.push({ data, binary });
        } else if (window.socket.readyState === WebSocket.OPEN) {
            window.socket.send(data, { binary });
        }
    }
}

function toBuffer(data: RawData): Buffer {
    if (Buffer.isBuffer(data)) {
        return data;
    }
    return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
}
