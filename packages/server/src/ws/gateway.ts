import { clientMessageSchema, wsCloseCodes, type ServerMessage } from "@note/protocol";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import type { AuthPrincipal } from "../auth/principal.js";
import { verifyAccessToken } from "../auth/tokens.js";

/**
 * The single multiplexed socket (D16). Milestone 0 implements only the handshake and liveness; the
 * `sync`, `presence`, `notify` and `agent` channels are added by later milestones on top of the same
 * connection object, which is why the connection state is modelled properly here rather than inline.
 *
 * Authentication is by access token in the first frame, never by cookie: cookies would make the
 * socket subject to cross-site request forgery, and the upgrade request cannot carry a bearer header.
 */

/** No hello within this window and the socket is closed. Keeps unauthenticated sockets cheap. */
const handshakeTimeoutMs = 10_000;
/** Server-side liveness probe. A socket that misses two consecutive pongs is dropped. */
const heartbeatIntervalMs = 30_000;

export interface Connection {
    readonly socket: WebSocket;
    readonly clientId: string;
    principal: AuthPrincipal;
    /** Containers this connection is subscribed to. Populated in Milestone 1. */
    readonly subscriptions: Set<string>;
    send(message: ServerMessage): void;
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

export async function registerWebSocketGateway(app: FastifyInstance, registry: ConnectionRegistry): Promise<void> {
    app.get("/api/ws", { websocket: true }, (socket, request) => {
        const log = request.log.child({ scope: "ws" });
        let connection: Connection | undefined;
        let alive = true;

        const sendRaw = (message: ServerMessage) => {
            if (socket.readyState === socket.OPEN) {
                socket.send(JSON.stringify(message));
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

        socket.on("message", (raw) => {
            let parsed: unknown;
            try {
                parsed = JSON.parse(raw.toString());
            } catch {
                fail(wsCloseCodes.handshakeFailed, "Malformed frame");
                return;
            }

            const result = clientMessageSchema.safeParse(parsed);
            if (!result.success) {
                sendRaw({
                    channel: "system",
                    type: "error",
                    code: "bad_frame",
                    message: "Unrecognised message"
                });
                return;
            }
            const message = result.data;

            void (async () => {
                switch (message.type) {
                    case "hello": {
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
                        clearTimeout(handshakeTimer);
                        connection = {
                            socket,
                            clientId: message.clientId,
                            principal,
                            subscriptions: new Set(),
                            send: sendRaw,
                            close: (code, reason) => socket.close(code, reason)
                        };
                        registry.add(connection);
                        log.debug({ userId: principal.userId, clientId: message.clientId }, "socket authenticated");
                        sendRaw({
                            channel: "system",
                            type: "welcome",
                            userId: principal.userId,
                            serverTime: new Date().toISOString(),
                            // Bumped by the plugin registry in Milestone 2; constant until then.
                            pluginRegistryVersion: 0
                        });
                        return;
                    }
                    case "reauth": {
                        if (!connection) {
                            fail(wsCloseCodes.handshakeFailed, "Hello expected first");
                            return;
                        }
                        try {
                            connection.principal = await verifyAccessToken(app.config, message.accessToken);
                        } catch {
                            fail(wsCloseCodes.unauthorized, "Invalid access token");
                        }
                        return;
                    }
                    case "ping": {
                        sendRaw({ channel: "system", type: "pong" });
                        return;
                    }
                }
            })();
        });

        socket.on("close", () => {
            clearTimeout(handshakeTimer);
            clearInterval(heartbeat);
            if (connection) {
                registry.remove(connection);
                log.debug({ userId: connection.principal.userId }, "socket closed");
            }
        });

        socket.on("error", (error) => {
            log.debug({ err: error }, "socket error");
        });
    });
}
