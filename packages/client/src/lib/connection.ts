import { bootMark } from "@/lib/boot-timeline";
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import {
    decodeBinaryFrame,
    serverMessageSchema,
    wsCloseCodes,
    type BinaryFrame,
    type ClientMessage,
    type ServerMessage,
    type SocketWriteOp
} from "@note/protocol";
import { ref, type Ref } from "vue";

/**
 * The client half of the single multiplexed socket (D16). JSON frames are the control plane and reach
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

const baseDelayMs = 500;
const maxDelayMs = 30_000;
/**
 * How often to ask, and how long to wait for the answer.
 *
 * Three and three: silence is noticed at most a ping apart, then given a ping's worth of time to
 * break, so the worst case is about eight seconds counting the grace below and the ordinary case five
 * or six. The deadline is armed once and only an inbound frame disarms it, so the two numbers do not
 * have to be ordered — see {@link Connection.startHeartbeat}. It costs one small
 * frame every three seconds on an **idle** connection and none at all on a busy one, since any
 * inbound frame answers the question the ping was going to ask. That is worth a great deal less than
 * the minutes of a window insisting it is online while everything it does quietly fails.
 */
const heartbeatMs = 3_000;
const pongTimeoutMs = 3_000;
/**
 * How long a window may be *trying* before it admits it is offline.
 *
 * A grace, and a short one. A server being restarted closes its sockets properly and is usually back
 * within a second, and a red light for that is noise somebody learns to ignore — but an attempt that
 * simply hangs, which is what connecting into a vanished network does, would otherwise leave the
 * shell saying "reconnecting…" for as long as TCP takes to give up. So the count of failures cannot
 * be the only rule: something that never fails never counts.
 */
const offlineAfterMs = 2_000;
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
const openTimeoutMs = 8_000;

/**
 * How long a write may be unanswered before the promise is broken.
 *
 * Longer than any write takes and shorter than a person's patience. It is a backstop rather than the
 * mechanism: a socket that has gone is noticed by the heartbeat within about six seconds and breaks
 * every pending call on its way out (see {@link Connection.abandon}). What this catches is the case
 * that has no event at all — a server that read the frame, decided nothing, and answered nothing.
 */
const requestTimeoutMs = 30_000;

/** What a socket write answers with: the route's own status and JSON, and nothing else. */
export interface SocketAnswer {
    status: number;
    body: unknown;
}

/**
 * A write that could not be *made* — as distinct from one the server refused.
 *
 * The distinction is the whole reason this is its own class: a refusal is an answer and belongs to
 * the caller, while this means the socket is not a usable transport right now and the caller should
 * do what it did before there was one. `api` catches exactly this and falls back to `fetch`.
 */
export class SocketUnavailable extends Error {
    /**
     * Whether the write may safely be made again on another transport.
     *
     * **Getting this wrong makes containers in pairs**, so it is decided by the protocol rather than
     * by guessing: an `error` frame means the server refused before running anything (ADR 0138), and
     * a write that ran always comes back as a `response`, refusal included. So every server refusal
     * is retryable, and the only things that are not are local: a socket that died with the frame
     * already gone, and silence past the timeout. In those two the write may have committed, and a
     * fallback to `fetch` would be a second create nobody asked for.
     *
     * An earlier version had the client hold a list of codes that meant "did not run", agreed by
     * comment across two packages. Narrowing the socket to a registry of four operations is what
     * made the promise keepable and the list unnecessary.
     */
    readonly retryable: boolean;

    constructor(reason: string, retryable: boolean) {
        super(reason);
        this.name = "SocketUnavailable";
        this.retryable = retryable;
    }
}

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
    private offlineTimer: ReturnType<typeof setTimeout> | undefined;
    private closedByUs = false;
    private readonly listeners = new Set<Listener>();
    private readonly binaryListeners = new Set<BinaryListener>();
    /** Frames queued while the socket is not yet open; flushed after `welcome`. */
    private readonly queue: ClientMessage[] = [];
    private ready = false;
    /**
     * Writes waiting for an answer, by the id they were sent with (ADR 0138).
     *
     * **Not queued like {@link send}.** A queued frame is one the sender has stopped thinking about;
     * a write is one somebody is waiting on, and holding it until a socket comes back would leave the
     * caller unable to tell "sent" from "will be sent one day". So a write is attempted on a socket
     * that is open now or refused with {@link SocketUnavailable}, and the caller — `api` — falls back
     * to HTTP, which is where the retrying and the offline queue have always lived.
     */
    private readonly pending = new Map<
        string,
        {
            resolve: (answer: SocketAnswer) => void;
            reject: (error: Error) => void;
            timer: ReturnType<typeof setTimeout>;
        }
    >();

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
        });

        socket.addEventListener("message", (event) => {
            if (event.data instanceof ArrayBuffer) {
                const frame = decodeBinaryFrame(new Uint8Array(event.data));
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
                parsed = JSON.parse(String(event.data));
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
        });

        socket.addEventListener("close", (event) => {
            // A socket this object has already abandoned — see `abandon`. Its close arrives whenever
            // the network finally admits it, which can be minutes after a replacement is connected
            // and working, and acting on it then would tear down the good one.
            if (this.socket !== socket) {
                return;
            }
            this.ready = false;
            this.socket = undefined;
            /*
             * **Every way a socket ends has to break what it was carrying**, and this is the ordinary
             * one — a server restarting, a laptop's lid, a proxy timing out. `abandon` covers the
             * socket that dies without saying so; without this, a graceful close left a write waiting
             * for its own thirty-second backstop while the shell was already reconnected and healthy.
             * The test that found it took eight seconds to pass, which is what a missing wake-up
             * looks like from the outside.
             */
            this.breakPending("the socket closed");
            if (this.closedByUs) {
                this.state.value = "closed";
                return;
            }
            if (event.code === wsCloseCodes.unauthorized) {
                // Our token was rejected. Refreshing and retrying is right; if the session is really
                // gone the refresh fails and `connect` gives up on the next attempt.
                logger.info("socket unauthorized; refreshing session");
            }
            this.scheduleReconnect();
        });

        socket.addEventListener("error", () => {
            // `close` always follows; reconnection is handled there so it happens exactly once.
            logger.debug("socket error");
        });
    }

    close(): void {
        this.closedByUs = true;
        clearTimeout(this.reconnectTimer);
        clearTimeout(this.connectTimer);
        clearTimeout(this.offlineTimer);
        this.offlineTimer = undefined;
        this.stopHeartbeat();
        this.ready = false;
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
     * A write, over the socket, answered by id (ADR 0138).
     *
     * Resolves with whatever the operation answered — **a 4xx resolves**, because a refusal is an
     * answer and the caller has always been the one that reads a status. It rejects only when there
     * was no answer to be had: no socket, the socket dying underneath it, a server refusal that says
     * nothing ran, the caller's own `AbortSignal`, or silence past {@link requestTimeoutMs}.
     *
     * Cancellation is cooperative and the frame says so: a `cancel` asks the server to drop the
     * answer, and a write that has already committed stays committed. That is weaker than aborting a
     * `fetch`, and it is the trade this transport makes — the long cancellable calls were reads, and
     * reads are not on this channel.
     */
    request(op: SocketWriteOp, containerId?: string, body?: unknown, signal?: AbortSignal): Promise<SocketAnswer> {
        if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) {
            return Promise.reject(new SocketUnavailable("the socket is not open", true));
        }
        if (signal?.aborted) {
            return Promise.reject(new DOMException("Aborted", "AbortError"));
        }

        const id = crypto.randomUUID();
        return new Promise<SocketAnswer>((resolve, reject) => {
            const settle = (finish: () => void) => {
                const entry = this.pending.get(id);
                if (entry) {
                    clearTimeout(entry.timer);
                    this.pending.delete(id);
                }
                signal?.removeEventListener("abort", onAbort);
                finish();
            };
            const onAbort = () => {
                // The frame first, then the promise: the server drops an answer whose caller has
                // gone, and telling it after resolving would be telling it about a call it had
                // already been let off.
                this.sendNow({ channel: "system", type: "cancel", id });
                settle(() => reject(new DOMException("Aborted", "AbortError")));
            };
            const timer = setTimeout(() => {
                this.sendNow({ channel: "system", type: "cancel", id });
                settle(() => reject(new SocketUnavailable("the server did not answer", false)));
            }, requestTimeoutMs);

            this.pending.set(id, {
                resolve: (answer) => settle(() => resolve(answer)),
                reject: (error) => settle(() => reject(error)),
                timer
            });
            signal?.addEventListener("abort", onAbort, { once: true });
            this.sendNow({
                channel: "system",
                type: "request",
                id,
                op,
                ...(containerId !== undefined && { containerId }),
                ...(body !== undefined && { body })
            });
        });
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
                    clearTimeout(this.connectTimer);
                    this.connectTimer = undefined;
                    this.attempt = 0;
                    this.failures.value = 0;
                    this.looksOffline.value = false;
                    clearTimeout(this.offlineTimer);
                    this.offlineTimer = undefined;
                    this.ready = true;
                    this.scope.value = message.scope;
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
                    logger.info("socket ready");
                    break;
                case "reauthRequired":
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
                    break;
                case "response": {
                    const waiting = this.pending.get(message.replyTo);
                    waiting?.resolve({ status: message.status, body: message.body });
                    break;
                }
                case "error":
                    /*
                     * A `replyTo` makes this somebody's answer rather than the connection's news.
                     * It is the transport failing, not the route refusing — a route's refusal comes
                     * back as a `response` with its own status — so the promise breaks rather than
                     * resolving, and `api` falls back to HTTP.
                     */
                    if (message.replyTo && this.pending.has(message.replyTo)) {
                        this.pending.get(message.replyTo)?.reject(new SocketUnavailable(message.message, true));
                        break;
                    }
                    logger.warn("server error frame", message.code, message.message);
                    break;
                default:
                    break;
            }
        }

        for (const listener of this.listeners) {
            listener(message);
        }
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
     * Breaks every write still waiting on a socket that has gone.
     *
     * Silence is the worst answer available here: the caller is holding a promise for something a
     * person did, and a socket that is being replaced will never answer the frames the old one
     * carried. Breaking them lets `api` do the same thing it does for any unreachable transport.
     */
    private breakPending(reason: string): void {
        for (const entry of [...this.pending.values()]) {
            entry.reject(new SocketUnavailable(reason, false));
        }
        this.pending.clear();
    }

    private abandon(): void {
        this.breakPending("the socket was dropped");
        const dead = this.socket;
        clearTimeout(this.connectTimer);
        this.connectTimer = undefined;
        this.stopHeartbeat();
        this.ready = false;
        this.socket = undefined;
        try {
            dead?.close(4000, "No answer");
        } catch {
            // A socket that is already closing. Nothing to do about it and nothing that depends on it.
        }
        if (!this.closedByUs) {
            this.scheduleReconnect();
        }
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
        this.offlineTimer ??= setTimeout(() => {
            this.looksOffline.value = true;
        }, offlineAfterMs);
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
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
            connection.reconnectNow("the window is being looked at again");
        }
    });
}
