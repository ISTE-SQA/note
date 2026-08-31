import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { IncomingMessage } from "node:http";
import type { Agent } from "node:https";
import type { Duplex } from "node:stream";
import {
    decodeBinaryFrame,
    encodeBinaryFrame,
    encodeVersion,
    decodeVersion,
    type ClientMessage,
    type DocKind
} from "@note/protocol";
import type { LocalDocuments } from "./documents.js";
import type { Logger } from "../logger.js";
import { isOfflineToken, type Session } from "../session.js";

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
}

const docKey = (containerId: string, kind: DocKind): string => `${containerId}|${kind}`;

export class SyncGateway {
    private readonly server: WebSocketServer;
    private readonly windows = new Set<Downstream>();
    private upstream: WebSocket | undefined;
    private upstreamReady = false;
    private retry: ReturnType<typeof setTimeout> | undefined;
    private attempt = 0;
    /** What this process is subscribed to upstream, so a reconnect can re-establish exactly that. */
    private readonly upstreamSubscriptions = new Set<string>();

    constructor(private readonly options: GatewayOptions) {
        this.server = new WebSocketServer({ noServer: true });
        this.knownRegistryVersion = options.registryVersion?.read();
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
        const window: Downstream = { socket, token: undefined, clientId: undefined, subscriptions: new Set() };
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
        this.options.documents.apply(containerId, kind, frame.payload);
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
            return;
        }

        const url = new URL("/api/ws", this.options.session.serverUrl()!);
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        // Asked for each time rather than kept: the tunnel comes and goes underneath this, and an
        // agent from a session that has ended dials a port that is no longer listening.
        const agent = this.options.route?.agent();
        const socket = new WebSocket(url, agent ? { agent } : undefined);
        socket.binaryType = "nodebuffer";
        this.upstream = socket;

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
            if (!wasReady) {
                // Closed before it was ever welcomed: the handshake was refused, which is a different
                // problem from a network that went away and must not look like one in the log. A
                // rejected token and a malformed hello both land here.
                this.options.log.warn(
                    { code, reason: reason.toString("utf8") },
                    "the server closed the socket before welcoming this app"
                );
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
            this.attempt = 0;
            this.options.log.info("connected to the server");
            // Re-establish everything this process was watching, each with its own version vector.
            for (const key of [...this.upstreamSubscriptions]) {
                const [containerId = "", kind = "content"] = key.split("|") as [string, DocKind];
                this.sendSubscribe(containerId, kind);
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

        this.toWindows(raw);
    }

    private fromUpstreamBinary(data: Buffer): void {
        const frame = decodeBinaryFrame(data);
        if (!frame) {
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
