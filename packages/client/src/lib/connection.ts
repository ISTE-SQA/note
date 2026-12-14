import { bootMark } from "@/lib/boot-timeline";
import { logger } from "@/lib/logger";
import { runningInDesktop } from "@/lib/window-controls";
import { api } from "@/state/auth";
import {
    decodeBinaryFrame,
    serverMessageSchema,
    wsCloseCodes,
    type BinaryFrame,
    type ClientMessage,
    type ServerMessage,
    isSocketRead,
    type ClientRequest,
    type SocketOp
} from "@note/protocol";
import { ref, type Ref } from "vue";

/**
 * The client half of the single multiplexed socket. JSON frames are the control plane and reach
 * {@link Connection.on}; binary frames carry CRDT payloads and reach {@link Connection.onBinary}. The
 * `sync`, `presence`, `notify` and `agent` channels all ride this one connection.
 *
 * Reconnection is exponential backoff with jitter. Two tabs reconnecting after a deploy must not
 * arrive in lockstep, which is the entire reason for the jitter.
 *
 * ### Noticing that it has stopped working
 *
 * A WebSocket whose network has gone does **not** fire `close`. Nothing was gracefully shut, so the
 * socket sits in `OPEN` until the operating system's TCP timers give up, which is minutes — and for
 * all of those minutes the shell believes it is connected, shows no reconnection, and quietly fails
 * every write. Pulling the cable is the ordinary case, not the exotic one.
 *
 * The server already pings every thirty seconds and drops a socket that misses two, but that is the
 * *server* noticing, and a protocol-level ping is invisible to a browser: the runtime answers it
 * without telling anybody. So the client runs the same trick in the other direction, over the
 * `ping`/`pong` frames the protocol has always carried — {@link heartbeatMs} apart, with
 * {@link pongTimeoutMs} to answer — and treats silence as a dead socket, which puts the reconnection
 * where it belongs instead of waiting for TCP.
 *
 * **Any inbound frame counts as a pong.** A busy socket is a live socket, and a shell that pinged a
 * connection already carrying CRDT traffic would be asking a question it had just been answered.
 */

export type ConnectionState = "idle" | "connecting" | "open" | "reconnecting" | "closed";

type Listener = (message: ServerMessage) => void;
type BinaryListener = (frame: BinaryFrame) => void;

/** The `system` frame of one `type`, narrowed for the handler that answers it. */
type SystemFrame<T extends string> = Extract<ServerMessage, { channel: "system"; type: T }>;

const baseDelayMs = 500;
const maxDelayMs = 30_000;
/**
 * How often to ask, and how long to wait for the answer.
 *
 * Silence is noticed at most a ping apart, then given the timeout to break. The deadline is armed
 * once and only an inbound frame disarms it, so the two numbers do not have to be ordered — see
 * {@link Connection.startHeartbeat}. It costs one small frame every few seconds on an **idle**
 * connection and none at all on a busy one, since any inbound frame answers the question the ping was
 * going to ask. That is worth a great deal less than the minutes of a window insisting it is online
 * while everything it does quietly fails.
 */
// Lengthened 2026-11-27 ("even high latency and low bandwidth should still count as online"): at
// three seconds a link with a multi-second round trip — or one still delivering a large frame, which
// holds the pong behind it — was dropped and redialled for ever, and the dot flapped red. Silence of
// five plus fifteen is still noticed in about twenty seconds, and the browser's own `offline` (below)
// is instant when the machine knows.
const heartbeatMs = 5_000;
const pongTimeoutMs = 15_000;
/**
 * How long a window may be *trying* before it admits it is offline.
 *
 * A grace, and a short one. A server being restarted closes its sockets properly and is usually back
 * within a second, and a red light for that is noise somebody learns to ignore — but an attempt that
 * simply hangs, which is what connecting into a vanished network does, would otherwise leave the
 * shell saying "reconnecting…" for as long as TCP takes to give up. So the count of failures cannot
 * be the only rule: something that never fails never counts.
 */
const offlineAfterMs = 6_000;
/**
 * How long one attempt to connect may take before it is given up on.
 *
 * Without this the retrying stops after a single attempt, and it does so invisibly. A `close` is what
 * schedules the next try, and a connection into a network that accepts the TCP and then swallows
 * everything — a captive portal, a black-holing firewall, a tunnel that has dropped — never opens and
 * never closes: the socket sits in `CONNECTING` for as long as the operating system allows. The shell
 * then said "reconnecting…" for ever while making exactly one attempt, which is the worst of both
 * behaviours.
 */
const openTimeoutMs = 20_000;

/**
 * How long a write may be unanswered before the promise is broken.
 *
 * Longer than any write takes and shorter than a person's patience. It is a backstop rather than the
 * mechanism: a socket that has gone is noticed by the heartbeat within about six seconds and breaks
 * every pending call on its way out (see {@link Connection.abandon}). What this catches is the case
 * that has no event at all — a server that read the frame, decided nothing, and answered nothing.
 */
const requestTimeoutMs = 30_000;

/**
 * How long a call may wait for a socket to send it on before it is given up as unreachable.
 *
 * A call made while the socket is connecting or reconnecting is held, not refused: the first reads of
 * a page are made before the socket has said hello, and a write made in a moment's gap would
 * otherwise fail for no reason a person could see. Ten seconds is longer than a reconnection takes
 * and about as long as somebody waits on a spinner before deciding it is broken.
 */
const sendWaitMs = 10_000;

/** How many times a read lost with its socket is sent again on the next one. */
const readAttempts = 3;

/**
 * How many feed positions a window remembers, and when ({@link Connection.rewind}). Only a change is
 * kept, so at a pong every five seconds on a busy instance this reaches back two hours and more.
 */
const positionsKept = 1_500;

/** The longest a socket asked to catch up waits before it reconnects: the server spreads them already. */
const resyncJitterMs = 250;

/** What an operation answers with: the route's own status and JSON, and a read's entity tag. */
export interface SocketAnswer {
    status: number;
    body: unknown;
    etag?: string | undefined;
}

/** What an operation sends besides its name: what the HTTP route would read from its URL and body. */
export interface SocketCall {
    params?: Record<string, string> | undefined;
    query?: Record<string, string> | undefined;
    body?: unknown;
    ifNoneMatch?: string | undefined;
    idempotencyKey?: string | undefined;
}

/**
 * A call that could not be *made*, or whose fate is unknown — as distinct from one the server refused.
 *
 * A refusal is an answer and belongs to the caller ({@link SocketRefusal}, or a `response` with a 4xx).
 * This means the socket is not a usable transport right now, and `api` reports it the way it always
 * reported an unreachable server: "Cannot reach the server".
 */
export class SocketUnavailable extends Error {
    /**
     * Whether the call may safely be made again.
     *
     * **Getting this wrong makes containers in pairs**, so it is decided by the protocol rather than
     * by guessing. A call that never left this tab may be made again. A read may always be made again.
     * A write that was sent and never answered may not: it may have committed, and a second attempt
     * would be a second create nobody asked for. That is the one case reported as not retryable.
     */
    readonly retryable: boolean;

    constructor(reason: string, retryable: boolean) {
        super(reason);
        this.name = "SocketUnavailable";
        this.retryable = retryable;
    }
}

/**
 * The server refused before running anything — an `error` frame answering a call (ADR 0138).
 *
 * Validation, the per-account budget, an expired credential, a render token asking outside its
 * container. Nothing happened, which is the guarantee the frame type carries.
 */
export class SocketRefusal extends Error {
    constructor(
        readonly code: string,
        message: string
    ) {
        super(message);
        this.name = "SocketRefusal";
    }
}

/** The `request` frame for call `id` of `op`, carrying only the parts of `call` that are set. */
function requestFrame(id: string, op: SocketOp, call: SocketCall): ClientRequest {
    return {
        channel: "system",
        type: "request",
        id,
        op,
        ...(call.params && { params: call.params }),
        ...(call.query && { query: call.query }),
        ...(call.body !== undefined && { body: call.body }),
        ...(call.ifNoneMatch && { ifNoneMatch: call.ifNoneMatch }),
        ...(call.idempotencyKey && { idempotencyKey: call.idempotencyKey })
    };
}

interface Call {
    readonly frame: ClientRequest;
    readonly read: boolean;
    /** Whether the current socket has been given the frame. Cleared when a read is to be sent again. */
    sent: boolean;
    attempts: number;
    resolve(answer: SocketAnswer): void;
    reject(error: Error): void;
    /** The deadline for being sent at all ({@link sendWaitMs}), then for being answered. */
    timer: ReturnType<typeof setTimeout> | undefined;
}

/** The one socket a window holds; see the module comment. */
export class Connection {
    readonly state: Ref<ConnectionState> = ref("idle");
    readonly clientId = crypto.randomUUID();

    private socket: WebSocket | undefined;
    private attempt = 0;
    private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    private pongTimer: ReturnType<typeof setTimeout> | undefined;
    private connectTimer: ReturnType<typeof setTimeout> | undefined;
    /**
     * How many reconnections have been tried and failed, for anything that has to tell "a moment's
     * gap" from "this is not working" — the connection indicator, above all. `state` cannot say it:
     * `reconnecting` is the same word for the first attempt and the fortieth.
     */
    readonly failures: Ref<number> = ref(0);
    /**
     * Whether this has stopped looking like a gap and started looking like being offline.
     *
     * Separate from {@link state} because `reconnecting` is the same word for the first attempt and
     * the fortieth, and separate from {@link failures} because an attempt into a vanished network does
     * not fail — it hangs, and a rule that counts failures would wait for TCP exactly as before.
     */
    readonly looksOffline: Ref<boolean> = ref(false);
    /**
     * The one container this connection may see, when it was opened with a render token (ADR 0006).
     *
     * `undefined` for every session a person holds. Set from `welcome`, so it is known before
     * anything asks: a scoped socket is refused a container copy outright (ADR 0135), and the tree
     * reads over HTTP instead rather than asking and handling the refusal.
     */
    readonly scope: Ref<string | undefined> = ref(undefined);
    /**
     * Where the server's change feed stood the last time this socket was told (`welcome`, `pong`):
     * past it, every change was pushed to this socket live or is still settling. Absent from a desktop
     * app's own process and from a scoped socket, neither of which a tab catches up from.
     */
    private position: number | undefined;
    /**
     * The position the socket that went before this one last heard, set as each socket is welcomed.
     * What a reconnect asks `containersSince` from, so the changes made while the socket was down
     * reach the views as changes (`state/containers/sync.ts`). `undefined` on a first connection.
     */
    resumeFrom: number | undefined;
    /**
     * Every position this window has been told and when, oldest first, a change at a time. What a
     * `resync` close rewinds through: the last position may already count changes whose frames were
     * lost on the way here ({@link rewind}).
     */
    private readonly positions: { at: number; position: number }[] = [];
    private offlineTimer: ReturnType<typeof setTimeout> | undefined;
    private closedByUs = false;
    private readonly listeners = new Set<Listener>();
    private readonly binaryListeners = new Set<BinaryListener>();
    /** Frames queued while the socket is not yet open; flushed after `welcome`. */
    private readonly queue: ClientMessage[] = [];
    private ready = false;
    /**
     * Calls waiting to be sent or answered, by the id they go with (ADR 0138).
     *
     * **Held across a reconnection, not refused while there is no socket.** Every container read and
     * write a person makes goes through here, and the page's first ones are made before the socket has
     * said hello; refusing them would leave the sidebar empty on every load. So a call waits up to
     * {@link sendWaitMs} for a socket to send it on, and is refused only when that passes, when the
     * connection looks offline, or when the tab signs out.
     */
    private readonly calls = new Map<string, Call>();
    /** The pieces of large answers still arriving, by the call they answer. */
    private readonly pieces = new Map<string, string[]>();
    /**
     * Whether the current socket has sent its hello. A read may go out right behind it, in the same
     * flight, and the server holds it until the hello is verified — which saves the first listing of a
     * page a round trip. A write waits for `welcome`: if the hello were refused it would be unclear
     * whether the write behind it ran, and a write is the one call that must never be guessed about.
     */
    private helloSent = false;

    /**
     * **A fresh credential is announced, not only surrendered on request** (2026-09-10).
     *
     * `reauthRequired` used to be the only thing that ever sent one, which is sound against a server:
     * it is the party that knows when a token has stopped working, and it can ask. It is not sound
     * against the **desktop app**, whose socket ends in the main process and which holds no credential
     * of its own — the one it dials the server with is whatever a window last said `hello` with.
     *
     * So an app relaunched with no server is a deadlock. The window signs in from the local session,
     * says hello with an offline token, and the gateway will not dial without a real one. The window
     * then refreshes over HTTP the moment the server is reachable — the copy is walking it happily by
     * this point — and the only channel that could hand that token to the gateway is a prompt from
     * the server the gateway is not connected to. It stays "reconnecting" until the app is restarted
     * at a moment the server happens to be up; ADR 0135's own comment names the accident that used to
     * hide this, which was the shell dropping and rebuilding its socket every six seconds.
     *
     * Unsolicited is safe: the server's `reauth` handler verifies the token and that it belongs to
     * the same account, which is exactly what it does for one it asked for.
     */
    constructor() {
        // Never released: this object is the page's one connection and outlives every socket it
        // builds. `close()` is "stop for now" rather than a disposal, so unsubscribing there would
        // lose the announcement for the socket that comes after it.
        api.onTokenChanged((token) => {
            if (this.ready) {
                this.announce(token);
            }
        });
    }

    /**
     * The token the other end last heard from this socket — in `hello`, or in a `reauth` since.
     *
     * Kept because the announcement above waits for `welcome`, and a token can change in between:
     * the desktop window says hello with the session the machine remembers (ADR 0002) while the real
     * one is still being fetched, and on a launch the app answers slowly. Nothing said so, the app would
     * not dial with a placeholder, and it sat on "reconnecting" until the real token expired and was
     * refreshed a quarter of an hour later. `welcome` compares, and says it then.
     */
    private toldToken: string | undefined;

    private announce(token: string): void {
        this.toldToken = token;
        this.sendNow({ channel: "system", type: "reauth", accessToken: token });
    }

    on(listener: Listener): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    onBinary(listener: BinaryListener): () => void {
        this.binaryListeners.add(listener);
        return () => this.binaryListeners.delete(listener);
    }

    async connect(): Promise<void> {
        this.closedByUs = false;
        let token: string | undefined;
        try {
            token = await api.validToken();
        } catch (error) {
            // The refresh did not reach the server, which says nothing about the session. `closed` is
            // what the shell reads as signed out, so this is a reconnection like any other.
            logger.debug("could not refresh the token before connecting", error);
            this.scheduleReconnect();
            return;
        }
        if (!token) {
            // No session: nothing to connect with. The router is already sending the user to login.
            this.state.value = "closed";
            return;
        }

        this.state.value = this.attempt === 0 ? "connecting" : "reconnecting";

        const url = new URL("/api/ws", window.location.href);
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        const socket = new WebSocket(url);
        // Without this the runtime hands back a `Blob`, whose only readers are asynchronous — every
        // CRDT frame would arrive a task late and out of order relative to the JSON control plane.
        socket.binaryType = "arraybuffer";
        this.socket = socket;

        // This attempt's own deadline. Cleared by `welcome`, which is the only thing that counts as
        // having connected — an `open` with no welcome behind it is a socket that has said nothing.
        clearTimeout(this.connectTimer);
        this.connectTimer = setTimeout(() => {
            if (this.socket === socket && !this.ready) {
                logger.info("giving up on a connection that never opened");
                this.abandon();
            }
        }, openTimeoutMs);

        socket.addEventListener("open", () => {
            // The token goes in the first frame, never in the URL: query strings end up in proxy
            // logs and in the browser's history, and a bearer header is not available on upgrade.
            this.toldToken = token;
            this.sendNow({ channel: "system", type: "hello", accessToken: token, clientId: this.clientId });
            this.helloSent = true;
            this.dispatchAll();
        });

        socket.addEventListener("message", (event) => {
            this.receiveFrame(event.data);
        });

        socket.addEventListener("close", (event) => {
            this.socketClosed(socket, event);
        });

        socket.addEventListener("error", () => {
            // `close` always follows; reconnection is handled there so it happens exactly once.
            logger.debug("socket error");
        });
    }

    /** One inbound frame: binary to the binary listeners, JSON to {@link handle}; a malformed one is dropped. */
    private receiveFrame(data: unknown): void {
        // **Any** frame proves the socket carries traffic — binary too. Only JSON used to disarm the
        // heartbeat, so a socket busy delivering a large document was declared dead (2026-11-27).
        clearTimeout(this.pongTimer);
        this.pongTimer = undefined;
        if (data instanceof ArrayBuffer) {
            const frame = decodeBinaryFrame(new Uint8Array(data));
            if (!frame) {
                logger.warn("dropped malformed binary frame");
                return;
            }
            for (const listener of this.binaryListeners) {
                listener(frame);
            }
            return;
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse(String(data));
        } catch {
            logger.warn("dropped malformed frame");
            return;
        }
        const result = serverMessageSchema.safeParse(parsed);
        if (!result.success) {
            logger.warn("dropped unrecognised frame", parsed);
            return;
        }
        this.handle(result.data);
    }

    /** A `close` of `socket`: ignored for an abandoned socket, otherwise settles its calls and closes or reconnects. */
    private socketClosed(socket: WebSocket, event: CloseEvent): void {
        // A socket this object has already abandoned — see `abandon`. Its close arrives whenever
        // the network finally admits it, which can be minutes after a replacement is connected
        // and working, and acting on it then would tear down the good one.
        if (this.socket !== socket) {
            return;
        }
        this.ready = false;
        this.helloSent = false;
        this.socket = undefined;
        /*
         * **Every way a socket ends has to settle what it was carrying**, and this is the ordinary
         * one — a server restarting, a laptop's lid, a proxy timing out. `abandon` covers the
         * socket that dies without saying so; without this, a graceful close left a write waiting
         * for its own thirty-second backstop while the shell was already reconnected and healthy.
         * The test that found it took eight seconds to pass, which is what a missing wake-up
         * looks like from the outside.
         */
        this.lostSocket("the socket closed");
        if (this.closedByUs) {
            this.state.value = "closed";
            return;
        }
        if (event.code === wsCloseCodes.resync) {
            this.rewind(event.reason);
            this.reconnectSoon();
            return;
        }
        if (event.code === wsCloseCodes.unauthorized) {
            // Our token was rejected. Refreshing and retrying is right; if the session is really
            // gone the refresh fails and `connect` gives up on the next attempt.
            logger.info("socket unauthorized; refreshing session");
        }
        this.scheduleReconnect();
    }

    /** Where the feed stands, as a `welcome` or `pong` said; remembered with when, if it moved. */
    private told(position: number | undefined): void {
        this.position = position;
        const last = this.positions.at(-1);
        if (position === undefined || last?.position === position) {
            return;
        }
        this.positions.push({ at: Date.now(), position });
        if (this.positions.length > positionsKept) {
            this.positions.splice(0, this.positions.length - positionsKept);
        }
    }

    /**
     * **Resume from before the frames were lost**, for a socket closed with `resync` (2026-12-14).
     *
     * The server closes it because frames meant for it may have been lost on the bus between its
     * instances, and `reason` says how many milliseconds ago that may have begun. The last position
     * this window was told may already count those changes — the feed settled past them while their
     * frames went nowhere — so a catch-up from it would skip exactly what it is for. The newest
     * position told at least that long ago does not; when nothing that old is remembered, the oldest
     * is the best there is. A reason that is not a number says nobody knows, and the last position is
     * kept: every position lags the feed by its settle window, which covers a short gap on its own.
     */
    private rewind(reason: string): void {
        if (!/^\d+$/.test(reason) || this.position === undefined || this.positions.length === 0) {
            return;
        }
        const before = Date.now() - Number(reason);
        let held = this.positions[0]!;
        for (let index = this.positions.length - 1; index >= 0; index -= 1) {
            if (this.positions[index]!.at <= before) {
                held = this.positions[index]!;
                break;
            }
        }
        this.position = Math.min(this.position, held.position);
    }

    /**
     * Reconnects in a moment, not on the backoff's ladder: the server asked for it and is up, so this
     * is neither a failure to count nor a reason to look offline.
     */
    private reconnectSoon(): void {
        logger.info("the server asked this socket to reconnect and catch up");
        this.stopHeartbeat();
        this.state.value = "reconnecting";
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => void this.connect(), Math.random() * resyncJitterMs);
    }

    close(): void {
        this.closedByUs = true;
        clearTimeout(this.reconnectTimer);
        clearTimeout(this.connectTimer);
        clearTimeout(this.offlineTimer);
        this.offlineTimer = undefined;
        this.stopHeartbeat();
        this.ready = false;
        this.helloSent = false;
        this.failCalls(() => new SocketUnavailable("the connection was closed", true));
        this.socket?.close(1000, "Client closing");
        this.socket = undefined;
        this.state.value = "closed";
    }

    send(message: ClientMessage): void {
        if (this.ready) {
            this.sendNow(message);
        } else {
            this.queue.push(message);
        }
    }

    /**
     * A container operation, over the socket, answered by id (ADR 0138).
     *
     * Resolves with whatever the operation answered — **a 4xx resolves**, because a refusal by the
     * route is an answer and the caller has always been the one that reads a status. It rejects with
     * {@link SocketRefusal} when the server refused before running anything, and with
     * {@link SocketUnavailable} when there was no answer to be had: no socket within
     * {@link sendWaitMs}, the connection looking offline, a write's socket dying underneath it, the
     * caller's own `AbortSignal`, or silence past {@link requestTimeoutMs}.
     *
     * Cancellation is cooperative and the frame says so: a `cancel` asks the server to drop the
     * answer, and an operation that has already run stays run — as a handler behind an abandoned
     * `fetch` always did.
     */
    request(op: SocketOp, call: SocketCall = {}, signal?: AbortSignal): Promise<SocketAnswer> {
        if (signal?.aborted) {
            return Promise.reject(new DOMException("Aborted", "AbortError"));
        }
        if (this.closedByUs || this.state.value === "closed") {
            return Promise.reject(new SocketUnavailable("there is no connection", true));
        }
        if (this.looksOffline.value) {
            return Promise.reject(new SocketUnavailable("the server cannot be reached", true));
        }

        const id = crypto.randomUUID();
        const frame = requestFrame(id, op, call);
        return new Promise<SocketAnswer>((resolve, reject) => {
            const settle = (finish: () => void) => {
                const entry = this.calls.get(id);
                if (entry) {
                    clearTimeout(entry.timer);
                    this.calls.delete(id);
                }
                this.pieces.delete(id);
                signal?.removeEventListener("abort", onAbort);
                finish();
            };
            const onAbort = () => {
                // The frame first, then the promise: the server drops an answer whose caller has
                // gone, and telling it after resolving would be telling it about a call it had
                // already been let off.
                if (this.calls.get(id)?.sent) {
                    this.sendNow({ channel: "system", type: "cancel", id });
                }
                settle(() => reject(new DOMException("Aborted", "AbortError")));
            };
            const entry: Call = {
                frame,
                read: isSocketRead(op),
                sent: false,
                attempts: 0,
                resolve: (answer) => settle(() => resolve(answer)),
                reject: (error) => settle(() => reject(error)),
                timer: undefined
            };
            this.calls.set(id, entry);
            signal?.addEventListener("abort", onAbort, { once: true });
            this.awaitSending(entry);
            this.dispatch(entry);
        });
    }

    /** Starts the wait for a socket to send on. Replaced by the answer's deadline once it is sent. */
    private awaitSending(entry: Call): void {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
            if (!entry.sent) {
                entry.reject(new SocketUnavailable("the server could not be reached", true));
            }
        }, sendWaitMs);
    }

    /** Sends a call on the current socket, if it may go now. Otherwise it waits for `open` or `welcome`. */
    private dispatch(entry: Call): void {
        if (entry.sent || this.socket?.readyState !== WebSocket.OPEN) {
            return;
        }
        if (!this.ready && !(entry.read && this.helloSent)) {
            return;
        }
        entry.sent = true;
        entry.attempts += 1;
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
            this.sendNow({ channel: "system", type: "cancel", id: entry.frame.id });
            entry.reject(new SocketUnavailable("the server did not answer", entry.read));
        }, requestTimeoutMs);
        this.sendNow(entry.frame);
    }

    private dispatchAll(): void {
        for (const entry of [...this.calls.values()]) {
            this.dispatch(entry);
        }
    }

    private failCalls(error: (entry: Call) => Error | undefined): void {
        for (const entry of [...this.calls.values()]) {
            const failure = error(entry);
            if (failure) {
                entry.reject(failure);
            }
        }
    }

    /**
     * CRDT payloads. Deliberately **not** queued like {@link send}: a queued update is a snapshot of a
     * document as it was before the socket dropped, and the document layer re-subscribes with its
     * version vector on reconnect anyway, so anything held here would be re-sent a second time.
     * Dropping it is the cheaper half of the same outcome.
     */
    sendBinary(frame: Uint8Array<ArrayBuffer>): void {
        if (this.ready && this.socket?.readyState === WebSocket.OPEN) {
            this.socket.send(frame);
        }
    }

    /**
     * Try again now, rather than when the backoff says.
     *
     * Does nothing to a healthy socket and nothing to one this code closed on purpose — a window that
     * has signed out must not reconnect itself because somebody switched back to the tab.
     */
    reconnectNow(why: string): void {
        if (this.closedByUs || this.state.value === "open" || this.state.value === "connecting") {
            return;
        }
        logger.info(`reconnecting now: ${why}`);
        clearTimeout(this.reconnectTimer);
        this.attempt = 0;
        void this.connect();
    }

    private sendNow(message: ClientMessage): void {
        if (this.socket?.readyState === WebSocket.OPEN) {
            this.socket.send(JSON.stringify(message));
        }
    }

    private handle(message: ServerMessage): void {
        // Anything at all, not only a pong: the question this asks is whether the socket carries
        // traffic, and a frame is a better answer than the one it was going to ask for.
        clearTimeout(this.pongTimer);
        this.pongTimer = undefined;

        if (message.channel === "system") {
            switch (message.type) {
                case "welcome":
                    this.welcomed(message);
                    break;
                case "pong":
                    this.told(message.position ?? this.position);
                    break;
                case "reauthRequired":
                    this.reauthenticate();
                    break;
                case "responsePart":
                    this.holdPart(message);
                    break;
                case "response":
                    this.answer(message);
                    break;
                case "error":
                    this.refuse(message);
                    break;
                default:
                    break;
            }
        }

        for (const listener of this.listeners) {
            listener(message);
        }
    }

    /** The server took the `hello`: the socket is open, and everything held for it goes out. */
    private welcomed(message: SystemFrame<"welcome">): void {
        clearTimeout(this.connectTimer);
        this.connectTimer = undefined;
        this.attempt = 0;
        this.failures.value = 0;
        this.looksOffline.value = false;
        clearTimeout(this.offlineTimer);
        this.offlineTimer = undefined;
        this.ready = true;
        this.scope.value = message.scope;
        // Before `open`, which is what the reconnect watchers wake on.
        this.resumeFrom = this.position;
        this.told(message.position);
        this.state.value = "open";
        bootMark("socket");
        this.startHeartbeat();
        // A token adopted between `hello` and now; see `toldToken`.
        if (api.token && api.token !== this.toldToken) {
            this.announce(api.token);
        }
        for (const queued of this.queue.splice(0)) {
            this.sendNow(queued);
        }
        this.dispatchAll();
        logger.info("socket ready");
    }

    /** The server wants a fresh token on this socket. */
    private reauthenticate(): void {
        void api
            .validToken()
            .then((token) => {
                if (token) {
                    this.sendNow({ channel: "system", type: "reauth", accessToken: token });
                }
            })
            .catch((error: unknown) => {
                // Nobody answered the refresh; the server closes the socket, and the
                // reconnection asks again.
                logger.debug("could not refresh the token the socket asked for", error);
            });
    }

    /** One piece of an answer too large for one frame, held until the `response` that ends it. */
    private holdPart(message: SystemFrame<"responsePart">): void {
        if (this.calls.has(message.replyTo)) {
            const held = this.pieces.get(message.replyTo);
            if (held) {
                held.push(message.text);
            } else {
                this.pieces.set(message.replyTo, [message.text]);
            }
        }
    }

    /** The answer to a call over the socket, reassembled from its pieces when it came in several. */
    private answer(message: SystemFrame<"response">): void {
        const waiting = this.calls.get(message.replyTo);
        if (!waiting) {
            return;
        }
        let body: unknown = message.body;
        if (message.text !== undefined) {
            const before = this.pieces.get(message.replyTo) ?? [];
            try {
                body = JSON.parse(before.join("") + message.text);
            } catch {
                waiting.reject(new SocketUnavailable("the answer arrived damaged", waiting.read));
                return;
            }
        }
        waiting.resolve({ status: message.status, body, etag: message.etag });
    }

    /** An error frame: a call's refusal when it names one, the connection's news otherwise. */
    private refuse(message: SystemFrame<"error">): void {
        /*
         * A `replyTo` makes this somebody's answer rather than the connection's news, and
         * it means the server ran nothing — a route's own refusal comes back as a
         * `response` with its status.
         */
        if (message.replyTo && this.calls.has(message.replyTo)) {
            this.calls.get(message.replyTo)?.reject(new SocketRefusal(message.code, message.message));
            return;
        }
        logger.warn("server error frame", message.code, message.message);
    }

    /**
     * Ask, and give it {@link pongTimeoutMs} to answer.
     *
     * The timeout is only armed when a ping is actually sent, and any inbound frame disarms it — see
     * {@link handle}. So on a busy connection this costs a frame every five seconds and nothing else,
     * and on a dead one it fires once and hands the socket to {@link scheduleReconnect}.
     */
    private startHeartbeat(): void {
        this.stopHeartbeat();
        this.heartbeatTimer = setInterval(() => {
            if (this.socket?.readyState !== WebSocket.OPEN) {
                return;
            }
            this.sendNow({ channel: "system", type: "ping" });
            /*
             * **Armed, never re-armed.** Clearing it here and setting it again would mean the next
             * ping cancelling the previous ping's deadline, so a timeout equal to or longer than the
             * interval could never fire at all — the two timers would take turns and the socket would
             * be declared healthy for ever. It cost a version of this that detected nothing while
             * looking exactly right.
             *
             * Only an inbound frame disarms it (see `handle`), which is the correct rule anyway: what
             * is being measured is silence, not the fate of one particular ping.
             */
            this.pongTimer ??= setTimeout(() => {
                logger.info("no answer from the socket; treating it as gone");
                this.abandon();
            }, pongTimeoutMs);
        }, heartbeatMs);
    }

    /**
     * Give up on this socket **without waiting for it to agree**.
     *
     * `close()` is a request, not an act: it sends a close frame and waits for the peer's, and on a
     * network that has silently gone there is no peer to answer, so the `close` event does not fire —
     * for as long as TCP takes, which is the very wait the heartbeat exists to avoid. Depending on it
     * made the heartbeat detect the problem perfectly and then do nothing about it.
     *
     * So the socket is dropped here and the reconnection scheduled directly. `close()` is still called
     * afterwards, out of tidiness rather than hope; the reference is cleared first so that whenever it
     * does fire, the handler recognises a socket that is no longer this object's and leaves it alone.
     */
    /**
     * Settles what a socket that has gone was carrying.
     *
     * Silence is the worst answer available here: the caller is holding a promise for something a
     * person did, and a socket that is being replaced will never answer the frames the old one
     * carried. What was never sent waits for the next socket. A read that was sent is sent again on
     * it, a few times — reading twice is harmless. A write that was sent is reported as unknown,
     * because it may have run, and making it again is how one container becomes two.
     */
    private lostSocket(reason: string): void {
        this.pieces.clear();
        for (const entry of [...this.calls.values()]) {
            if (!entry.sent) {
                continue;
            }
            if (entry.read && entry.attempts < readAttempts) {
                entry.sent = false;
                this.awaitSending(entry);
                continue;
            }
            entry.reject(new SocketUnavailable(reason, false));
        }
    }

    private abandon(): void {
        const dead = this.socket;
        clearTimeout(this.connectTimer);
        this.connectTimer = undefined;
        this.stopHeartbeat();
        this.ready = false;
        this.helloSent = false;
        this.socket = undefined;
        this.lostSocket("the socket was dropped");
        try {
            dead?.close(4000, "No answer");
        } catch {
            // A socket that is already closing. Nothing to do about it and nothing that depends on it.
        }
        if (!this.closedByUs) {
            this.scheduleReconnect();
        }
    }

    /** Offline, said: the dot goes red, and what is still waiting for a socket is told now. */
    private admitOffline(): void {
        this.looksOffline.value = true;
        // As `fetch` tells a page with no network, rather than at the end of its own wait.
        this.failCalls((entry) =>
            entry.sent ? undefined : new SocketUnavailable("the server cannot be reached", true)
        );
    }

    /**
     * The browser says the machine has **no network at all** — the one direction `navigator.onLine` is
     * reliable in. Offline at once, rather than after the heartbeat's silence. Not in the desktop or
     * Android app, whose window talks to this machine's own core over loopback, which is still there;
     * that core decides being offline for them.
     */
    networkGone(): void {
        if (this.closedByUs || runningInDesktop()) {
            return;
        }
        logger.info("the browser says the network is gone");
        if (this.socket) {
            this.abandon();
        }
        clearTimeout(this.offlineTimer);
        this.offlineTimer = undefined;
        this.admitOffline();
    }

    private stopHeartbeat(): void {
        clearInterval(this.heartbeatTimer);
        clearTimeout(this.pongTimer);
        this.heartbeatTimer = undefined;
        this.pongTimer = undefined;
    }

    private scheduleReconnect(): void {
        this.stopHeartbeat();
        this.failures.value += 1;
        this.attempt += 1;
        // Armed once and left running until something connects: restarting it on every attempt would
        // mean a shell that never admits to being offline as long as it keeps trying, which is the
        // whole of the problem.
        this.offlineTimer ??= setTimeout(() => this.admitOffline(), offlineAfterMs);
        const backoff = Math.min(baseDelayMs * 2 ** (this.attempt - 1), maxDelayMs);
        const delay = backoff / 2 + Math.random() * (backoff / 2);
        this.state.value = "reconnecting";
        logger.debug(`reconnecting in ${Math.round(delay)}ms (attempt ${this.attempt})`);
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => void this.connect(), delay);
    }
}

export const connection = new Connection();

/**
 * The two moments when waiting out a backoff is the wrong thing to do.
 *
 * A backoff is a guess about when the network might be back. These are the browser saying it *is*
 * back, and a person looking at the window again — and against either of those, sitting on a
 * thirty-second timer is the shell being slower than the machine it is running on for no reason.
 *
 * Both go through {@link Connection.reconnectNow}, which drops the pending timer and the attempt
 * count: what follows is a fresh start, not the next rung of a ladder that was climbed while the
 * cable was out.
 */
if (typeof window !== "undefined") {
    window.addEventListener("online", () => connection.reconnectNow("the browser says the network is back"));
    // The one direction the browser is reliable in: no network at all. Said at once, rather than after
    // the heartbeat's twenty seconds (2026-11-27).
    window.addEventListener("offline", () => connection.networkGone());
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
            connection.reconnectNow("the window is being looked at again");
        }
    });
}
