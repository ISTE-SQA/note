import {
    serverMessageSchema,
    wsCloseCodes,
    type ContainerChanged,
    type PluginIdentity,
    type ServerMessage,
    type ServiceChanges,
    type ServiceHello
} from "@note/protocol";
import { backoffDelay, defaultBackoff, type BackoffOptions } from "./backoff.js";
import { FeedPositions } from "./catch-up.js";
import { PluginApiError } from "./errors.js";
import { silentLogger, type Logger } from "./logger.js";

/**
 * The push half of a plugin service: one authenticated WebSocket to the platform's `/api/ws`,
 * carrying the events the plugin's manifest declared, already filtered to the container types its
 * token owns. A service is stateless and may be restarted at any moment, so this class keeps no
 * cursor across a restart: the first connection of a process is a gap, and the plugin reconciles
 * through the REST client if it cares (`onReady`).
 *
 * **A reconnect within a process is not a gap** (2026-12-14): the platform tells the socket the
 * change feed's position, and the next socket asks for what happened past it (`catch-up.ts`). The
 * answer arrives as ordinary `containerChanged` events, marked `replayed` — at least once, so a
 * change the old socket heard may be heard again. A socket the platform closes with `resync`, because
 * its instances lost frames between them, reconnects at once and catches up the same way.
 *
 * Reconnection is exponential backoff with jitter, as in the browser client's `Connection`. The one
 * behavioural difference is authentication: the browser can refresh an expired access token, whereas
 * a service token is static. A socket closed as unauthorized therefore ends the stream instead of
 * reconnecting — the credential is wrong, and hammering the platform will not fix it.
 */

export type EventStreamState = "idle" | "connecting" | "open" | "reconnecting" | "closed";

/**
 * The slice of `WebSocket` this class uses. Node 24 has a global `WebSocket` that satisfies it; tests
 * pass a fake, which is why the SDK never names the global directly.
 */
export interface WebSocketLike {
    readyState: number;
    send(data: string): void;
    close(code?: number, reason?: string): void;
    addEventListener(type: "open" | "message" | "close" | "error", listener: (event: never) => void): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

/** `WebSocket.OPEN`, spelled out so the class never depends on the global constructor. */
const socketOpen = 1;

/** The longest a socket asked to catch up waits before it reconnects: the platform spreads them already. */
const resyncJitterMs = 250;

export interface PluginEventStreamOptions {
    /** Platform origin. `http`/`https` are rewritten to `ws`/`wss`; `ws`/`wss` are used as given. */
    baseUrl: string;
    token: string;
    /** Stable identifier for this service instance. Defaults to a per-process UUID. */
    clientId?: string;
    createWebSocket?: WebSocketFactory;
    logger?: Logger;
    reconnect?: Partial<BackoffOptions>;
    /**
     * How long to wait for `serviceWelcome` before assuming the socket is a black hole. A half-open
     * connection through a proxy accepts the hello and answers nothing; only a timeout catches that.
     */
    handshakeTimeoutMs?: number;
    /** Idle ping interval keeping proxies from reaping the socket. 0 disables it. */
    heartbeatMs?: number;
}

type MessageListener = (message: ServerMessage) => void;
/** What a container listener is told besides the event. */
export interface ContainerChangedMeta {
    /** Replayed by a catch-up after a reconnect rather than pushed as it happened. */
    replayed: boolean;
}

type ContainerListener = (event: ContainerChanged, meta: ContainerChangedMeta) => void;
type StateListener = (state: EventStreamState) => void;

/**
 * A plugin service's socket to the platform's event stream: connects, reconnects with backoff, and
 * hands each container change to the handlers registered for it.
 */
export class PluginEventStream {
    readonly clientId: string;

    private readonly url: string;
    private readonly token: string;
    private readonly createWebSocket: WebSocketFactory;
    private readonly logger: Logger;
    private readonly backoff: BackoffOptions;
    private readonly handshakeTimeoutMs: number;
    private readonly heartbeatMs: number;

    private socket: WebSocketLike | undefined;
    private currentState: EventStreamState = "idle";
    private attempt = 0;
    private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    private handshakeTimer: ReturnType<typeof setTimeout> | undefined;
    private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    private closedByUs = false;
    private currentIdentity: PluginIdentity | undefined;
    private readonly positions = new FeedPositions();

    private readonly messageListeners = new Set<MessageListener>();
    private readonly containerListeners = new Set<ContainerListener>();
    private readonly stateListeners = new Set<StateListener>();
    private readonly readyWaiters: { resolve: (identity: PluginIdentity) => void; reject: (error: Error) => void }[] =
        [];

    constructor(options: PluginEventStreamOptions) {
        this.url = toWebSocketUrl(options.baseUrl);
        this.token = options.token;
        this.clientId = options.clientId ?? crypto.randomUUID();
        this.createWebSocket = options.createWebSocket ?? ((url) => new WebSocket(url) as WebSocketLike);
        this.logger = options.logger ?? silentLogger;
        this.backoff = { ...defaultBackoff, ...options.reconnect };
        this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000;
        this.heartbeatMs = options.heartbeatMs ?? 30_000;
    }

    get state(): EventStreamState {
        return this.currentState;
    }

    /** Who the platform said we are, from the last `serviceWelcome`. Undefined before the handshake. */
    get identity(): PluginIdentity | undefined {
        return this.currentIdentity;
    }

    /** Every frame the platform sends, already validated against `serverMessageSchema`. */
    on(listener: MessageListener): () => void {
        this.messageListeners.add(listener);
        return () => this.messageListeners.delete(listener);
    }

    onContainerChanged(listener: ContainerListener): () => void {
        this.containerListeners.add(listener);
        return () => this.containerListeners.delete(listener);
    }

    onStateChange(listener: StateListener): () => void {
        this.stateListeners.add(listener);
        return () => this.stateListeners.delete(listener);
    }

    /** Opens the socket. Safe to call twice; the second call is a no-op while a socket exists. */
    start(): void {
        this.closedByUs = false;
        if (this.socket || this.currentState === "connecting") {
            return;
        }
        this.connect();
    }

    /**
     * Resolves with the identity from `serviceWelcome`. Rejects only when the stream gives up for
     * good — a rejected token — because every other failure is retried and would otherwise hide
     * behind a promise that never settles.
     */
    ready(): Promise<PluginIdentity> {
        if (this.currentIdentity && this.currentState === "open") {
            return Promise.resolve(this.currentIdentity);
        }
        return new Promise((resolve, reject) => {
            this.readyWaiters.push({ resolve, reject });
        });
    }

    close(): void {
        this.closedByUs = true;
        this.clearTimers();
        this.socket?.close(1000, "Service shutting down");
        this.socket = undefined;
        this.setState("closed");
        this.rejectWaiters(new PluginApiError("network", "Event stream closed", 0));
    }

    private connect(): void {
        this.setState(this.attempt === 0 ? "connecting" : "reconnecting");
        let socket: WebSocketLike;
        try {
            socket = this.createWebSocket(this.url);
        } catch (error) {
            // A constructor that throws (bad URL, exhausted file descriptors) is just another failure
            // to connect; treating it as one keeps the retry path single.
            this.logger.warn("could not create socket", error);
            this.scheduleReconnect();
            return;
        }
        this.socket = socket;

        socket.addEventListener("open", () => {
            // The token goes in the first frame rather than the URL: query strings end up in proxy
            // access logs, and an upgrade request carries no bearer header.
            const hello: ServiceHello = {
                channel: "system",
                type: "serviceHello",
                serviceToken: this.token,
                clientId: this.clientId
            };
            this.sendNow(hello);
            this.handshakeTimer = setTimeout(() => {
                this.logger.warn("no serviceWelcome within the handshake timeout; reconnecting");
                socket.close(1000, "Handshake timed out");
            }, this.handshakeTimeoutMs);
        });

        socket.addEventListener("message", (event: { data: unknown }) => {
            this.receive(event.data);
        });

        socket.addEventListener("close", (event: { code?: number; reason?: string }) => this.onClose(event));

        socket.addEventListener("error", () => {
            // `close` always follows, and reconnection lives there so it happens exactly once.
            this.logger.debug("event stream socket error");
        });
    }

    /** The socket closed: reconnect, at once for a `resync`, or give up for a rejected token. */
    private onClose(event: { code?: number; reason?: string }): void {
        this.socket = undefined;
        this.clearTimers();
        if (this.closedByUs) {
            this.setState("closed");
            return;
        }
        if (event.code === wsCloseCodes.resync) {
            this.positions.closed(event.reason ?? "");
            this.reconnectSoon();
            return;
        }
        this.positions.closed();
        if (event.code === wsCloseCodes.unauthorized || event.code === wsCloseCodes.handshakeFailed) {
            // Static credential: retrying cannot help, and a service that spins on a rejected
            // token is indistinguishable from an attack from the platform's side.
            this.logger.error(`event stream rejected (${event.code}); not reconnecting`);
            this.setState("closed");
            this.rejectWaiters(new PluginApiError("unauthorized", "Service token rejected by the platform", 401));
            return;
        }
        this.scheduleReconnect();
    }

    private receive(data: unknown): void {
        if (typeof data !== "string") {
            // Binary frames are CRDT payloads (`frames.ts`); services do not subscribe to `sync`.
            this.logger.debug("dropped binary frame");
            return;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(data);
        } catch {
            this.logger.warn("dropped malformed frame");
            return;
        }
        const result = serverMessageSchema.safeParse(parsed);
        if (!result.success) {
            this.logger.warn("dropped unrecognised frame");
            return;
        }
        this.handle(result.data);
    }

    private handle(message: ServerMessage): void {
        if (message.channel === "system") {
            switch (message.type) {
                case "serviceWelcome":
                    this.welcomed(message);
                    break;
                case "pong":
                    this.positions.heard(message.position);
                    break;
                case "containerChanged":
                    this.emitChange(message, false);
                    break;
                case "serviceChanges":
                    this.replay(message);
                    break;
                case "error":
                    this.logger.warn("platform error frame", message.code, message.message);
                    break;
                default:
                    break;
            }
        }

        for (const listener of this.messageListeners) {
            this.dispatch(() => listener(message));
        }
    }

    /**
     * `serviceWelcome`: the socket is open. Asks for what the previous socket may have missed, from
     * the position it last heard, before taking the new one.
     */
    private welcomed(message: Extract<ServerMessage, { type: "serviceWelcome" }>): void {
        this.attempt = 0;
        clearTimeout(this.handshakeTimer);
        this.handshakeTimer = undefined;
        this.currentIdentity = { pluginId: message.pluginId, containerTypes: message.containerTypes };
        // An older platform names no position, and is never asked: it would not understand.
        const owed = message.position === undefined ? undefined : this.positions.request();
        if (owed) {
            this.sendNow({ channel: "system", type: "serviceCatchUp", ...owed });
        }
        this.positions.heard(message.position);
        this.setState("open");
        this.startHeartbeat();
        this.resolveWaiters(this.currentIdentity);
        this.logger.info(`event stream ready for ${message.pluginId}`);
    }

    /** A catch-up's answer, handed to the container listeners as replayed events. */
    private replay(message: ServiceChanges): void {
        this.positions.answered();
        this.logger.info(`event stream caught up: ${message.changes.length} change(s) replayed`);
        if (message.truncated) {
            this.logger.warn("the catch-up was truncated; the rest is left to onReady's reconcile");
        }
        for (const change of message.changes) {
            this.emitChange({ channel: "system", type: "containerChanged", ...change }, true);
        }
    }

    private emitChange(event: ContainerChanged, replayed: boolean): void {
        for (const listener of this.containerListeners) {
            this.dispatch(() => listener(event, { replayed }));
        }
    }

    /** A throwing listener must not take the socket — or the process — down with it. */
    private dispatch(call: () => void): void {
        try {
            call();
        } catch (error) {
            this.logger.error("event listener threw", error);
        }
    }

    private sendNow(message: unknown): void {
        if (this.socket?.readyState === socketOpen) {
            this.socket.send(JSON.stringify(message));
        }
    }

    private startHeartbeat(): void {
        if (this.heartbeatMs <= 0) {
            return;
        }
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
            this.sendNow({ channel: "system", type: "ping" });
        }, this.heartbeatMs);
    }

    private scheduleReconnect(): void {
        this.attempt += 1;
        const delay = backoffDelay(this.attempt, this.backoff);
        this.setState("reconnecting");
        this.logger.debug(`event stream reconnecting in ${Math.round(delay)}ms (attempt ${this.attempt})`);
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => this.connect(), delay);
    }

    /**
     * Reconnects in a moment, not on the backoff's ladder: the platform asked for it and is up, so
     * this is no failure to count.
     */
    private reconnectSoon(): void {
        this.logger.info("the platform asked the event stream to reconnect and catch up");
        this.setState("reconnecting");
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => this.connect(), Math.random() * resyncJitterMs);
    }

    private clearTimers(): void {
        clearTimeout(this.reconnectTimer);
        clearTimeout(this.handshakeTimer);
        clearInterval(this.heartbeatTimer);
        this.reconnectTimer = undefined;
        this.handshakeTimer = undefined;
        this.heartbeatTimer = undefined;
    }

    private setState(state: EventStreamState): void {
        if (this.currentState === state) {
            return;
        }
        this.currentState = state;
        for (const listener of this.stateListeners) {
            this.dispatch(() => listener(state));
        }
    }

    private resolveWaiters(identity: PluginIdentity): void {
        for (const waiter of this.readyWaiters.splice(0)) {
            waiter.resolve(identity);
        }
    }

    private rejectWaiters(error: Error): void {
        for (const waiter of this.readyWaiters.splice(0)) {
            waiter.reject(error);
        }
    }
}

/**
 * `new URL("/api/ws", base)` keeps the port and any path-less base intact; only the scheme needs
 * translating, and a caller that already passed `wss://` gets it back unchanged.
 */
export function toWebSocketUrl(baseUrl: string): string {
    const url = new URL("/api/ws", baseUrl);
    if (url.protocol === "http:") {
        url.protocol = "ws:";
    } else if (url.protocol === "https:") {
        url.protocol = "wss:";
    }
    return url.toString();
}
