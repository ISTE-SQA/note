import { backoffDelay, defaultBackoff, sleep, type Logger } from "@note/plugin-sdk-server";

/**
 * RocketChat's realtime protocol — the one its own clients use (§7.7).
 *
 * RocketChat is a Meteor application, and Meteor's wire protocol is **DDP**: a JSON message stream
 * over a single WebSocket at `/websocket`. The web client, the desktop app and both mobile apps all
 * open exactly one of these, sign it in with the same session token the REST API issues, and
 * subscribe to a handful of named streams. Nothing polls. This is that socket, and it is deliberately
 * the same three subscriptions the official clients make:
 *
 * - `stream-room-messages` / `__my_messages__` — every message in every room this account is
 *   subscribed to, over one subscription. Not one per room: the server has a special case for this
 *   name, which is what makes an account in ninety rooms cost one subscription rather than ninety.
 * - `stream-notify-user` / `<uid>/subscriptions-changed` — unread counts, and a room this account has
 *   just been added to or removed from.
 * - `stream-notify-user` / `<uid>/rooms-changed` — a room renamed, its topic edited, archived.
 *
 * **What this does with an event is wake the mirror, not write.** The payload of a message event is
 * the whole message, so parsing it here and storing it directly is possible — and would be a second
 * writer, with its own idea of threads, quotes, attachments, reactions and deduplication, alongside
 * the thousand tested lines in `mirror.ts` that already do all of that. Instead an event names the
 * *room* that changed, and the mirror asks that one room what is new — one request, against the
 * high-water mark it already keeps. Latency goes from up to the poll interval down to the round trip;
 * a quiet server costs an idle socket instead of a request per interval; and there is still exactly
 * one piece of code that turns a RocketChat message into a container.
 *
 * **Dates arrive as EJSON.** Meteor sends `{"$date": 1787700412166}` where the REST API sends an ISO
 * string. Nothing here reads a date — one more reason the mirror does the fetching — but anything
 * that starts to must convert rather than assume.
 */

/**
 * The slice of `WebSocket` this needs, so a test can hand it a socket that is not one.
 *
 * Structurally what the platform's `WebSocket` already is, so the default factory is a constructor
 * call and nothing has to be adapted.
 */
export interface DdpSocket {
    send(data: string): void;
    close(): void;
    addEventListener(type: string, listener: (event: never) => void): void;
}

export type DdpSocketFactory = (url: string) => DdpSocket;

/** What happened upstream, reduced to the only thing the mirror needs: which room to go and ask. */
export type DdpEvent =
    /** A message was posted, edited or deleted in this room. */
    | { kind: "message"; roomId: string }
    /** This account's subscription to a room changed — its unread count, or the room itself arriving. */
    | { kind: "subscription"; roomId: string; unread?: number }
    /** The room itself changed: renamed, re-topiced, archived. */
    | { kind: "room"; roomId: string };

export interface DdpOptions {
    /** The server's HTTP address. The socket URL is derived from it — see {@link socketUrl}. */
    url: string;
    /**
     * A signed-in REST session.
     *
     * DDP's `login` takes `{ resume: <authToken> }`, which is the same token `/api/v1/login` returns,
     * so the credential itself is sent once and over HTTPS. Asked for per connection attempt rather
     * than held, because a reconnect after a long outage may need a fresh one.
     */
    session: () => Promise<{ userId: string; token: string }>;
    logger: Logger;
    /** Called for every routed event. Must not throw. */
    onEvent: (event: DdpEvent) => void;
    /**
     * Called once per successful connection, after the subscriptions are in place.
     *
     * Events that happened while the socket was down are simply gone — DDP has no replay — so every
     * connection, including the first, is a gap the caller has to close by reconciling. That is the
     * whole reason the poll survives this change rather than being deleted by it.
     */
    onResumed: () => void;
    socket?: DdpSocketFactory;
    /** How long a silent socket is left alone before this end pings it. */
    pingIntervalMs?: number;
    /** How long a ping waits for its pong before the connection is treated as dead. */
    pongTimeoutMs?: number;
}

/**
 * `http://chat.example` → `ws://chat.example/websocket`, and https → wss.
 *
 * Exported because it is the one part of this worth asserting on directly: a wrong scheme here is a
 * connection that fails in a way that looks like the server being down.
 */
export function socketUrl(url: string): string {
    const trimmed = url.replace(/\/+$/, "");
    return `${trimmed.replace(/^http/, "ws")}/websocket`;
}

/** Meteor's EJSON date, or an ISO string, or nothing. Only used for logging today. */
type Ejson = Record<string, unknown>;

interface DdpFrame {
    msg?: string;
    id?: string;
    session?: string;
    collection?: string;
    fields?: { eventName?: string; args?: unknown[] };
    error?: Ejson;
    result?: unknown;
    subs?: string[];
}

function stringAt(value: unknown, key: string): string | undefined {
    if (typeof value !== "object" || value === null) {
        return undefined;
    }
    const found = (value as Record<string, unknown>)[key];
    return typeof found === "string" ? found : undefined;
}

function numberAt(value: unknown, key: string): number | undefined {
    if (typeof value !== "object" || value === null) {
        return undefined;
    }
    const found = (value as Record<string, unknown>)[key];
    return typeof found === "number" ? found : undefined;
}

/**
 * One server's socket, kept open for as long as the service runs.
 *
 * Reconnects on its own with the same jittered backoff the REST client and the platform event stream
 * use, and gives up on nothing: a server that is down for an hour is a server this reconnects to when
 * it comes back, because the alternative — stopping after N attempts — is a mirror that silently
 * stops mirroring and needs a restart nobody knows to perform.
 */
export class DdpConnection {
    private readonly abort = new AbortController();
    private socket: DdpSocket | undefined;
    private live = false;
    private nextId = 0;
    /** The id of the `login` call in flight, so a `result` frame is read as the login's answer. */
    private loginId: string | undefined;
    /** Cleared on every frame; a socket that says nothing for long enough gets pinged. */
    private pingTimer: ReturnType<typeof setTimeout> | undefined;
    private pongTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly makeSocket: DdpSocketFactory;
    private readonly pingIntervalMs: number;
    private readonly pongTimeoutMs: number;

    constructor(private readonly options: DdpOptions) {
        this.makeSocket = options.socket ?? ((url) => new WebSocket(url) as unknown as DdpSocket);
        this.pingIntervalMs = options.pingIntervalMs ?? 25_000;
        this.pongTimeoutMs = options.pongTimeoutMs ?? 10_000;
    }

    /** True between "subscribed" and the socket closing. What the poll asks before skipping a pass. */
    get connected(): boolean {
        return this.live;
    }

    /** Runs until {@link stop}. Never rejects: a failed attempt is a backoff, not an error to raise. */
    async run(): Promise<void> {
        let attempt = 0;
        while (!this.abort.signal.aborted) {
            try {
                await this.attempt();
                // A clean close is still a disconnection. It resets the backoff, because a server that
                // hung up politely is not a server that is failing.
                attempt = 0;
            } catch (error) {
                attempt += 1;
                this.options.logger.warn(
                    `realtime connection to ${this.options.url} failed (attempt ${attempt})`,
                    error
                );
            }
            if (this.abort.signal.aborted) {
                return;
            }
            await sleep(backoffDelay(attempt, defaultBackoff), this.abort.signal);
        }
    }

    stop(): void {
        this.abort.abort();
        this.clearTimers();
        this.live = false;
        try {
            this.socket?.close();
        } catch {
            // A socket that is already gone is the state this wanted.
        }
    }

    /** One connection, from open to close. Resolves when it ends; rejects when it never started. */
    private async attempt(): Promise<void> {
        const session = await this.options.session();
        const socket = this.makeSocket(socketUrl(this.options.url));
        this.socket = socket;

        return new Promise<void>((resolve, reject) => {
            let settled = false;
            /** Whether this attempt ever got as far as being subscribed. Decides resolve vs reject. */
            let established = false;

            const finish = (error?: unknown): void => {
                if (settled) {
                    return;
                }
                settled = true;
                this.clearTimers();
                this.live = false;
                try {
                    socket.close();
                } catch {
                    // Already closed, which is what this was for.
                }
                if (error && !established) {
                    reject(error instanceof Error ? error : new Error(String(error)));
                } else {
                    resolve();
                }
            };

            const onAbort = (): void => finish();
            this.abort.signal.addEventListener("abort", onAbort, { once: true });

            socket.addEventListener("open", (() => {
                // DDP's handshake. `support` is the versions this end speaks; the server answers
                // `connected`, or `failed` with the version it wants instead.
                this.send({ msg: "connect", version: "1", support: ["1"] });
                this.armPing();
            }) as (event: never) => void);

            socket.addEventListener("message", ((event: { data: unknown }) => {
                this.armPing();
                let frame: DdpFrame;
                try {
                    frame = JSON.parse(String(event.data)) as DdpFrame;
                } catch {
                    // Meteor sends nothing but JSON; anything else is a proxy in the way.
                    return;
                }
                try {
                    established = this.handle(frame, session, established, finish);
                } catch (error) {
                    finish(error);
                }
            }) as (event: never) => void);

            socket.addEventListener("close", (() => {
                this.abort.signal.removeEventListener("abort", onAbort);
                finish(established ? undefined : new Error("the socket closed before it was subscribed"));
            }) as (event: never) => void);

            socket.addEventListener("error", ((event: { message?: string }) => {
                // `error` is followed by `close` on every implementation, so this only records why.
                this.options.logger.debug(`realtime socket error: ${event?.message ?? "unknown"}`);
            }) as (event: never) => void);
        });
    }

    /** Routes one frame. Returns whether the connection is established after it. */
    private handle(
        frame: DdpFrame,
        session: { userId: string; token: string },
        established: boolean,
        finish: (error?: unknown) => void
    ): boolean {
        switch (frame.msg) {
            case "ping":
                // Meteor pings an idle socket and expects the id back with the pong.
                this.send(frame.id ? { msg: "pong", id: frame.id } : { msg: "pong" });
                return established;
            case "pong":
                clearTimeout(this.pongTimer);
                this.pongTimer = undefined;
                return established;
            case "connected":
                this.loginId = this.id();
                this.send({ msg: "method", method: "login", id: this.loginId, params: [{ resume: session.token }] });
                return established;
            case "failed":
                finish(new Error("this RocketChat speaks a DDP version this client does not"));
                return established;
            case "result": {
                if (frame.id !== this.loginId) {
                    return established;
                }
                if (frame.error) {
                    // A refused `login` is the credential, and retrying it in a tight loop is how an
                    // account gets locked. The backoff around `attempt` is what keeps that slow.
                    finish(new Error(`RocketChat refused the realtime login: ${describe(frame.error)}`));
                    return established;
                }
                this.subscribe(session.userId);
                this.live = true;
                this.options.onResumed();
                return true;
            }
            case "nosub":
                // One stream refused — usually a permission — while the others are fine. Worth saying
                // once, not worth tearing the connection down for.
                this.options.logger.warn(`RocketChat refused a realtime subscription: ${describe(frame.error ?? {})}`);
                return established;
            case "changed":
                this.route(frame);
                return established;
            default:
                return established;
        }
    }

    private subscribe(userId: string): void {
        this.send({
            msg: "sub",
            id: this.id(),
            name: "stream-room-messages",
            params: ["__my_messages__", false]
        });
        for (const stream of ["subscriptions-changed", "rooms-changed"]) {
            this.send({
                msg: "sub",
                id: this.id(),
                name: "stream-notify-user",
                params: [`${userId}/${stream}`, false]
            });
        }
    }

    /** A `changed` frame from one of the three streams, reduced to a room id. */
    private route(frame: DdpFrame): void {
        const args = frame.fields?.args ?? [];
        if (frame.collection === "stream-room-messages") {
            // `args[0]` is the whole message; `rid` is the only field read.
            const roomId = stringAt(args[0], "rid");
            if (roomId) {
                this.options.onEvent({ kind: "message", roomId });
            }
            return;
        }
        if (frame.collection !== "stream-notify-user") {
            return;
        }
        // Both user streams are `[action, record]`. `removed` carries an id and no room, and is left
        // to the reconciling pass rather than acted on here: deciding that a container should go is a
        // judgement about the tree, not about a socket frame.
        const record = args[1];
        const roomId = stringAt(record, "rid") ?? stringAt(record, "_id");
        if (!roomId) {
            return;
        }
        if (frame.fields?.eventName?.endsWith("/subscriptions-changed")) {
            const unread = numberAt(record, "unread");
            this.options.onEvent({ kind: "subscription", roomId, ...(unread === undefined ? {} : { unread }) });
            return;
        }
        this.options.onEvent({ kind: "room", roomId });
    }

    private send(frame: Record<string, unknown>): void {
        this.socket?.send(JSON.stringify(frame));
    }

    private id(): string {
        this.nextId += 1;
        return String(this.nextId);
    }

    /**
     * The liveness check, and the reason this is not left to TCP.
     *
     * A socket through a load balancer that has stopped forwarding is a socket that stays *open* and
     * silent, which to a mirror is indistinguishable from a quiet afternoon — and is how a realtime
     * client goes deaf for hours. So: silence long enough, send a ping; no pong soon enough, treat
     * the connection as dead and let the reconnect loop build a new one.
     */
    private armPing(): void {
        clearTimeout(this.pingTimer);
        this.pingTimer = setTimeout(() => {
            this.send({ msg: "ping", id: this.id() });
            clearTimeout(this.pongTimer);
            this.pongTimer = setTimeout(() => {
                this.options.logger.warn(`realtime socket to ${this.options.url} stopped answering; reconnecting`);
                try {
                    this.socket?.close();
                } catch {
                    // The close handler is what actually reconnects; this only asks for it.
                }
            }, this.pongTimeoutMs);
        }, this.pingIntervalMs);
    }

    private clearTimers(): void {
        clearTimeout(this.pingTimer);
        clearTimeout(this.pongTimer);
        this.pingTimer = undefined;
        this.pongTimer = undefined;
    }
}

function describe(error: Ejson): string {
    const message = typeof error.message === "string" ? error.message : undefined;
    const reason = typeof error.reason === "string" ? error.reason : undefined;
    return message ?? reason ?? JSON.stringify(error);
}
