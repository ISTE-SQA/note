import { clientMessageSchema, wsCloseCodes, type ServerMessage } from "@note/protocol";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import type { AuthPrincipal } from "../auth/principal.js";
import { verifyAccessToken } from "../auth/tokens.js";
import type { SyncHub } from "./sync.js";

/**
 * The single multiplexed socket (D16). One authenticated connection carries `system`, `sync`,
 * `presence`, `notify` and `agent`; JSON frames are the control plane and binary frames carry CRDT
 * payloads.
 *
 * Authentication is by access token in the first frame, never by cookie: a cookie would make the
 * socket subject to cross-site request forgery, and the upgrade request cannot carry a bearer header.
 */

/** No hello within this window and the socket is closed. Keeps unauthenticated sockets cheap. */
const handshakeTimeoutMs = 10_000;
/** Server-side liveness probe. A socket that misses two consecutive pongs is dropped. */
const heartbeatIntervalMs = 30_000;

export interface Connection {
    readonly socket: WebSocket;
    readonly clientId: string;
    readonly displayName: string;
    principal: AuthPrincipal;
    /** Containers this connection is subscribed to on the `sync` channel. */
    readonly subscriptions: Set<string>;
    send(message: ServerMessage): void;
    /** Sends an already-serialised frame that the protocol union does not describe (relayed presence). */
    sendRaw(message: unknown): void;
    sendBinary(frame: Uint8Array): void;
    close(code: number, reason: string): void;
}

export class ConnectionRegistry {
    private readonly byUser = new Map<string, Set<Connection>>();

    add(connection: Connection): void {
        let set = this.byUser.get(connection.principal.userId);
        if (!set) {
            set = new Set();
            this.byUser.set(connection.principal.userId, set);
        }
        set.add(connection);
    }

    remove(connection: Connection): void {
        const set = this.byUser.get(connection.principal.userId);
        if (!set) {
            return;
        }
        set.delete(connection);
        if (set.size === 0) {
            this.byUser.delete(connection.principal.userId);
        }
    }

    forUser(userId: string): readonly Connection[] {
        return [...(this.byUser.get(userId) ?? [])];
    }

    all(): readonly Connection[] {
        return [...this.byUser.values()].flatMap((set) => [...set]);
    }

    get size(): number {
        let total = 0;
        for (const set of this.byUser.values()) {
            total += set.size;
        }
        return total;
    }
}

export async function registerWebSocketGateway(
    app: FastifyInstance,
    registry: ConnectionRegistry,
    sync: SyncHub
): Promise<void> {
    app.get("/api/ws", { websocket: true }, (socket, request) => {
        const log = request.log.child({ scope: "ws" });
        let connection: Connection | undefined;
        let alive = true;

        const sendRaw = (message: unknown) => {
            if (socket.readyState === socket.OPEN) {
                socket.send(JSON.stringify(message));
            }
        };
        const sendBinary = (frame: Uint8Array) => {
            if (socket.readyState === socket.OPEN) {
                socket.send(frame, { binary: true });
            }
        };

        const fail = (code: number, reason: string) => {
            sendRaw({ channel: "system", type: "error", code: String(code), message: reason });
            socket.close(code, reason);
        };

        const handshakeTimer = setTimeout(() => {
            if (!connection) {
                log.debug("closing socket: no hello frame");
                fail(wsCloseCodes.handshakeFailed, "Handshake timeout");
            }
        }, handshakeTimeoutMs);

        const heartbeat = setInterval(() => {
            if (!alive) {
                log.debug({ userId: connection?.principal.userId }, "closing socket: heartbeat missed");
                socket.terminate();
                return;
            }
            alive = false;
            socket.ping();
        }, heartbeatIntervalMs);

        socket.on("pong", () => {
            alive = true;
        });

        socket.on("message", (raw, isBinary) => {
            if (isBinary) {
                if (!connection) {
                    fail(wsCloseCodes.handshakeFailed, "Hello expected first");
                    return;
                }
                const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array(raw as Buffer);
                void sync.update(connection, bytes);
                return;
            }

            let parsed: unknown;
            try {
                parsed = JSON.parse(raw.toString());
            } catch {
                fail(wsCloseCodes.handshakeFailed, "Malformed frame");
                return;
            }

            const result = clientMessageSchema.safeParse(parsed);
            if (!result.success) {
                sendRaw({ channel: "system", type: "error", code: "bad_frame", message: "Unrecognised message" });
                return;
            }
            const message = result.data;

            void (async () => {
                if (message.type === "hello") {
                    if (connection) {
                        sendRaw({
                            channel: "system",
                            type: "error",
                            code: "already_connected",
                            message: "Hello already received"
                        });
                        return;
                    }
                    let principal: AuthPrincipal;
                    try {
                        principal = await verifyAccessToken(app.config, message.accessToken);
                    } catch {
                        fail(wsCloseCodes.unauthorized, "Invalid access token");
                        return;
                    }
                    const user = await app.authService.findUser(principal.userId);
                    if (!user) {
                        fail(wsCloseCodes.unauthorized, "Account is no longer active");
                        return;
                    }

                    clearTimeout(handshakeTimer);
                    connection = {
                        socket,
                        clientId: message.clientId,
                        displayName: user.displayName,
                        principal,
                        subscriptions: new Set(),
                        send: sendRaw,
                        sendRaw,
                        sendBinary,
                        close: (code, reason) => socket.close(code, reason)
                    };
                    registry.add(connection);
                    log.debug({ userId: principal.userId, clientId: message.clientId }, "socket authenticated");
                    connection.send({
                        channel: "system",
                        type: "welcome",
                        userId: principal.userId,
                        serverTime: new Date().toISOString(),
                        // Bumped by the plugin registry in Milestone 2; constant until then.
                        pluginRegistryVersion: 0
                    });
                    return;
                }

                if (!connection) {
                    fail(wsCloseCodes.handshakeFailed, "Hello expected first");
                    return;
                }

                switch (message.type) {
                    case "reauth":
                        try {
                            connection.principal = await verifyAccessToken(app.config, message.accessToken);
                        } catch {
                            fail(wsCloseCodes.unauthorized, "Invalid access token");
                        }
                        return;
                    case "ping":
                        connection.send({ channel: "system", type: "pong" });
                        return;
                    case "subscribe":
                        await sync.subscribe(connection, message);
                        return;
                    case "unsubscribe":
                        sync.unsubscribe(connection, message);
                        return;
                    case "awareness":
                        sync.presence(connection, message);
                        return;
                }
            })();
        });

        socket.on("close", () => {
            clearTimeout(handshakeTimer);
            clearInterval(heartbeat);
            if (connection) {
                sync.detach(connection);
                registry.remove(connection);
                log.debug({ userId: connection.principal.userId }, "socket closed");
            }
        });

        socket.on("error", (error) => {
            log.debug({ err: error }, "socket error");
        });
    });
}
