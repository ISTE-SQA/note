import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import {
    decodeBinaryFrame,
    serverMessageSchema,
    wsCloseCodes,
    type BinaryFrame,
    type ClientMessage,
    type ServerMessage
} from "@note/protocol";
import { ref, type Ref } from "vue";
import { randomUUID } from "@note/ui/lib/ids";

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

export class Connection {
    readonly state: Ref<ConnectionState> = ref("idle");
    readonly clientId = randomUUID();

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
    private offlineTimer: ReturnType<typeof setTimeout> | undefined;
    private closedByUs = false;
    private readonly listeners = new Set<Listener>();
    private readonly binaryListeners = new Set<BinaryListener>();
    /** Frames queued while the socket is not yet open; flushed after `welcome`. */
    private readonly queue: ClientMessage[] = [];
    private ready = false;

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
        const token = await api.validToken();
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
     * CRDT payloads. Deliberately **not** queued like {@link send}: a queued update is a snapshot of a
     * document as it was before the socket dropped, and the document layer re-subscribes with its
     * version vector on reconnect anyway, so anything held here would be re-sent a second time.
     * Dropping it is the cheaper half of the same outcome.
     */
    sendBinary(frame: Uint8Array): void {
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
                    this.state.value = "open";
                    this.startHeartbeat();
                    for (const queued of this.queue.splice(0)) {
                        this.sendNow(queued);
                    }
                    logger.info("socket ready");
                    break;
                case "reauthRequired":
                    void api.validToken().then((token) => {
                        if (token) {
                            this.sendNow({ channel: "system", type: "reauth", accessToken: token });
                        }
                    });
                    break;
                case "error":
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
    private abandon(): void {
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
