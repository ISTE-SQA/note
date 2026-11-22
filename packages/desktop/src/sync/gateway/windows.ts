import { WebSocket, type RawData } from "ws";
import {
    decodeBinaryFrame,
    encodeBinaryFrame,
    encodeVersion,
    decodeVersion,
    type ClientMessage,
    type DocKind
} from "@note/protocol";
import type { LocalDocuments } from "../documents.js";
import type { Logger } from "../../logger.js";
import { isOfflineToken } from "../../session.js";
import { docKey, toBuffer } from "./wire.js";

/**
 * The window side of the gateway (ADR 0042): the sockets the windows open to `/api/ws`, which end in
 * this process, and the frames this process answers for them itself — hello, ping, reauth,
 * subscriptions from the copy, refused writes — rather than forwarding.
 *
 * A module of its own because it is the half of the peer in the middle that never touches the
 * network: everything it needs of the server side is in {@link WindowLink}, and the server side asks
 * of it only to reach the windows and to know their newest credential.
 */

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

/** What the window side asks of the gateway's server side. */
export interface WindowLink {
    readonly log: Logger;
    readonly documents: LocalDocuments;
    /** Whether there is a live connection to the server. */
    online(): boolean;
    /** What the server last said the plugin registry is at. */
    registryVersion(): number | undefined;
    /** Dials the server, when nothing is in the way. */
    connect(): void;
    /** Dials the server at once, from the bottom of the retry ladder. */
    redial(): void;
    /** Sends a frame to the server when it is welcomed; drops it otherwise. */
    toUpstream(data: string | Uint8Array, binary?: boolean): void;
    /** Keeps a frame that has to reach the server for its next welcome. */
    holdForServer(frame: string): void;
    /** Keeps this peer subscribed upstream to a document. */
    subscribeUpstream(containerId: string, kind: DocKind): void;
}

/** The windows attached to this process's socket, in the order they connected. */
export class GatewayWindows {
    private readonly windows = new Set<Downstream>();

    constructor(private readonly link: WindowLink) {}

    /** How many windows are attached. */
    get size(): number {
        return this.windows.size;
    }

    /** The newest access token a window offered that a server would accept. See `SyncGateway.token`. */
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

    /** Closes every window's socket and forgets them. */
    closeAll(): void {
        for (const window of this.windows) {
            window.socket.close();
        }
        this.windows.clear();
    }

    /** Sends a frame to every window whose socket is open. */
    send(data: string | Uint8Array, binary = false): void {
        for (const window of this.windows) {
            if (window.socket.readyState === WebSocket.OPEN) {
                window.socket.send(data, { binary });
            }
        }
    }

    /** Asks every window for a current access token, in the protocol's own words. */
    askToReauth(): void {
        for (const window of this.windows) {
            window.socket.send(JSON.stringify({ channel: "system", type: "reauthRequired" }));
        }
    }

    /** Takes a window's socket on: its frames are handled here from now until it closes. */
    accept(socket: WebSocket): void {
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
                this.link.log.warn({ err: error }, "a frame from the window could not be handled");
            }
        });
        socket.on("close", () => {
            this.windows.delete(window);
            if (this.windows.size === 0) {
                // Nothing is watching, but the documents stay resident and stay saved. The upstream
                // socket is kept: a background resync with no window open is the point of this
                // process holding the session at all.
                this.link.log.debug("no window is watching the socket");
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

        if (message.channel === "agent" && !this.link.online()) {
            this.link.holdForServer(JSON.stringify(message));
            return;
        }
        this.link.toUpstream(JSON.stringify(message));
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
                pluginRegistryVersion: this.link.registryVersion() ?? 0
            })
        );
        this.link.connect();
    }

    /** A window's fresh credential: passed on when connected, and otherwise the reason to dial again. */
    private reauthWindow(window: Downstream, message: Extract<ClientMessage, { type: "reauth" }>): void {
        const fresh = message.accessToken !== window.token;
        window.token = message.accessToken;
        window.tokenAt = Date.now();
        if (this.link.online()) {
            // The server asked for this one; pass it on and leave the socket alone.
            this.link.toUpstream(JSON.stringify(message));
            return;
        }
        // Only when it is actually a different credential. Dialling again with the token that
        // was just refused is how a rejection becomes a loop.
        if (fresh && !isOfflineToken(message.accessToken)) {
            this.link.redial();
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
        const payload = this.link.documents.since(containerId, kind, from);
        const version = this.link.documents.version(containerId, kind);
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
        this.link.subscribeUpstream(containerId, kind);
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
        this.link.documents.applyLocal(containerId, kind, frame.payload);
        this.toOtherWindows(window, data);
        this.link.toUpstream(data, true);
    }

    private toOtherWindows(from: Downstream, data: Buffer): void {
        for (const window of this.windows) {
            if (window !== from && window.socket.readyState === WebSocket.OPEN) {
                window.socket.send(data, { binary: true });
            }
        }
    }
}
