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
 * **A message event carries the message, and the mirror stores it as it is** (ADR 0069). The
 * payload is the same document `chat.syncMessages` answers with, so it is read by the
 * same `toMessage` and written by the same loop in `mirror.ts` — still one piece of code that turns a
 * RocketChat message into a container, now without a request to RocketChat in front of it. What the
 * socket cannot say — a deletion, which is not on this stream — is still asked of the room.
 *
 * **Dates arrive as EJSON.** Meteor sends `{"$date": 1787700412166}` where the REST API sends an ISO
 * string; {@link fromEjson} converts a frame once, here, so nothing downstream has to know.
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

/** What happened upstream, reduced to what the mirror needs: which room to go and ask, or whose status moved. */
export type DdpEvent =
    /**
     * A message was posted, edited, reacted to or replied to in this room. `at` is when it was posted,
     * and `record` is the message document itself with its dates already ISO strings — the same
     * document a REST read returns (ADR 0069).
     */
    | { kind: "message"; roomId: string; at?: string; record: unknown }
    /** This account's subscription to a room changed — its unread count, or the room itself arriving. */
    | { kind: "subscription"; roomId: string; unread?: number }
    /** The room itself changed: renamed, re-topiced, archived, or a new last message. */
    | { kind: "room"; roomId: string; at?: string }
    /** Somebody on the server went online, away, busy or offline. */
    | { kind: "presence"; username: string; status: "online" | "away" | "busy" | "offline" };

/**
 * How this account's own socket counts towards its status.
 *
 * RocketChat keeps a status per signed-in connection and shows a person as the best of them, so this
 * is only ever "here" or "not at the keyboard". `busy` is a choice somebody makes, and `offline` would
 * be a socket that is not open.
 */
export type Presence = "online" | "away";

/** RocketChat's `user-status` numbers (`STATUS_MAP` in its presence service). Anything else is offline. */
const STATUSES = ["offline", "online", "away", "busy"] as const;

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

/** One socket message as a frame; undefined when it is not JSON. */
function parseFrame(data: unknown): DdpFrame | undefined {
    try {
        return JSON.parse(String(data)) as DdpFrame;
    } catch {
        // Meteor sends nothing but JSON; anything else is a proxy in the way.
        return undefined;
    }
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

/** A date off a frame, as ISO: Meteor's `{ $date: <ms> }`, or a string that already is one. */
function dateAt(value: unknown, key: string): string | undefined {
    if (typeof value !== "object" || value === null) {
        return undefined;
    }
    const found = (value as Record<string, unknown>)[key];
    const millis =
        typeof found === "string"
            ? Date.parse(found)
            : typeof found === "object" && found !== null && typeof (found as Ejson).$date === "number"
              ? ((found as Ejson).$date as number)
              : Number.NaN;
    return Number.isFinite(millis) ? new Date(millis).toISOString() : undefined;
}

/**
 * A frame's value with Meteor's dates (`{"$date": 1787700412166}`) turned into the ISO strings the REST
 * API sends for the same fields, all the way down. Nothing else differs between the two (ADR 0069),
 * which is what lets a message off the socket be read by the same code as one off `chat.syncMessages`.
 */
export function fromEjson(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(fromEjson);
    }
    if (typeof value !== "object" || value === null) {
        return value;
    }
    const record = value as Ejson;
    const keys = Object.keys(record);
    if (keys.length === 1 && keys[0] === "$date" && typeof record.$date === "number") {
        const millis = record.$date;
        return Number.isFinite(millis) ? new Date(millis).toISOString() : undefined;
    }
    return Object.fromEntries(keys.map((key) => [key, fromEjson(record[key])]));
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
    /** What this socket tells the server about the person, re-sent on every connection. */
    private presence: Presence = "away";
    /** Method calls waiting for their `result`, by id, so a refusal can be said with its name. */
    private readonly calls = new Map<string, string>();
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

    /**
     * Whether the person behind this account is here, as far as this socket is concerned.
     *
     * Held, and said again after every login: RocketChat forgets a connection's status with the
     * connection, and a fresh one starts out `online`. Saying it at once while connected; otherwise
     * the next login says it.
     */
    setPresence(presence: Presence): void {
        if (presence === this.presence) {
            return;
        }
        this.presence = presence;
        if (this.live) {
            this.call(`UserPresence:${presence}`, []);
        }
    }

    /**
     * A DDP method call, fired and not awaited. `false` when there is no signed-in socket to send it on.
     *
     * Nothing this is used for is worth waiting on — a status, a typing indicator — and a refusal is
     * logged under the method's name when its `result` comes back, which is all anybody could do with it.
     */
    call(method: string, params: unknown[]): boolean {
        if (!this.live) {
            return false;
        }
        const id = this.id();
        this.calls.set(id, method);
        this.send({ msg: "method", method, id, params });
        return true;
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
                const frame = parseFrame(event.data);
                if (frame === undefined) {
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

            this.logSocketErrors(socket);
        });
    }

    /** Logs, at debug, why a socket failed; the `close` that follows is what ends the attempt. */
    private logSocketErrors(socket: DdpSocket): void {
        socket.addEventListener("error", ((event: { message?: string }) => {
            // `error` is followed by `close` on every implementation, so this only records why.
            this.options.logger.debug(`realtime socket error: ${event?.message ?? "unknown"}`);
        }) as (event: never) => void);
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
                // Calls from a previous connection will never be answered on this one.
                this.calls.clear();
                this.loginId = this.id();
                this.send({ msg: "method", method: "login", id: this.loginId, params: [{ resume: session.token }] });
                return established;
            case "failed":
                finish(new Error("this RocketChat speaks a DDP version this client does not"));
                return established;
            case "result": {
                if (frame.id !== this.loginId) {
                    this.settleCall(frame);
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
                // The login made this connection count as the person being here. Unless a browser has
                // said so, they are not — see `realtime.ts` — and that is said before anything else.
                this.call(`UserPresence:${this.presence}`, []);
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

    /** The `result` of a method call other than the login: the call is forgotten, and a refusal logged by name. */
    private settleCall(frame: DdpFrame): void {
        const method = frame.id ? this.calls.get(frame.id) : undefined;
        if (method && frame.id) {
            this.calls.delete(frame.id);
            if (frame.error) {
                this.options.logger.warn(`RocketChat refused ${method}: ${describe(frame.error)}`);
            }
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
        // Everybody's status as it changes — what the dots beside faces and direct messages are drawn
        // from. Without it a status was only as fresh as the last full pass, a quarter of an hour.
        this.send({
            msg: "sub",
            id: this.id(),
            name: "stream-notify-logged",
            params: ["user-status", false]
        });
    }

    /** A `changed` frame from one of the four streams, reduced to a room id or a person's status. */
    private route(frame: DdpFrame): void {
        const args = frame.fields?.args ?? [];
        if (frame.collection === "stream-room-messages") {
            // `args[0]` is the whole message, handed on with its dates in REST's form (ADR 0069).
            const roomId = stringAt(args[0], "rid");
            if (roomId) {
                const at = dateAt(args[0], "ts");
                this.options.onEvent({ kind: "message", roomId, ...(at ? { at } : {}), record: fromEjson(args[0]) });
            }
            return;
        }
        if (frame.collection === "stream-notify-logged") {
            // `[userId, username, status, statusText, name, roles]`, with the status as a number.
            const record = args[0];
            if (frame.fields?.eventName !== "user-status" || !Array.isArray(record)) {
                return;
            }
            const [, username, code] = record as [unknown, unknown, unknown];
            if (typeof username === "string" && username) {
                const status = (typeof code === "number" && STATUSES[code]) || "offline";
                this.options.onEvent({ kind: "presence", username, status });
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
        // A new message moves the room's `lm`, which is what the rail sorts by.
        const at = dateAt(record, "lm");
        this.options.onEvent({ kind: "room", roomId, ...(at ? { at } : {}) });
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
