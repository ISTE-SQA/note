import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import { serverMessageSchema, wsCloseCodes, type ClientMessage, type ServerMessage } from "@note/protocol";
import { ref, type Ref } from "vue";

/**
 * The client half of the single multiplexed socket (D16). Milestone 0 uses it only to prove the
 * handshake works end to end; `sync`, `presence`, `notify` and `agent` subscribe to it later through
 * {@link Connection.on}.
 *
 * Reconnection is exponential backoff with jitter. Two tabs reconnecting after a deploy must not
 * arrive in lockstep, which is the entire reason for the jitter.
 */

export type ConnectionState = "idle" | "connecting" | "open" | "reconnecting" | "closed";

type Listener = (message: ServerMessage) => void;

const baseDelayMs = 500;
const maxDelayMs = 30_000;

export class Connection {
    readonly state: Ref<ConnectionState> = ref("idle");
    readonly clientId = crypto.randomUUID();

    private socket: WebSocket | undefined;
    private attempt = 0;
    private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    private closedByUs = false;
    private readonly listeners = new Set<Listener>();
    /** Frames queued while the socket is not yet open; flushed after `welcome`. */
    private readonly queue: ClientMessage[] = [];
    private ready = false;

    on(listener: Listener): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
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
        this.socket = socket;

        socket.addEventListener("open", () => {
            // The token goes in the first frame, never in the URL: query strings end up in proxy
            // logs and in the browser's history, and a bearer header is not available on upgrade.
            this.sendNow({ channel: "system", type: "hello", accessToken: token, clientId: this.clientId });
        });

        socket.addEventListener("message", (event) => {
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

    private sendNow(message: ClientMessage): void {
        if (this.socket?.readyState === WebSocket.OPEN) {
            this.socket.send(JSON.stringify(message));
        }
    }

    private handle(message: ServerMessage): void {
        if (message.channel === "system") {
            switch (message.type) {
                case "welcome":
                    this.attempt = 0;
                    this.ready = true;
                    this.state.value = "open";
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

    private scheduleReconnect(): void {
        this.attempt += 1;
        const backoff = Math.min(baseDelayMs * 2 ** (this.attempt - 1), maxDelayMs);
        const delay = backoff / 2 + Math.random() * (backoff / 2);
        this.state.value = "reconnecting";
        logger.debug(`reconnecting in ${Math.round(delay)}ms (attempt ${this.attempt})`);
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => void this.connect(), delay);
    }
}

export const connection = new Connection();
