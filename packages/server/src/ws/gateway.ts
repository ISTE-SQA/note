import { clientMessageSchema, wsCloseCodes, type ServerMessage } from "@note/protocol";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import type { AuthPrincipal, ServicePrincipal } from "../auth/principal.js";
import { verifyAccessToken } from "../auth/tokens.js";
import type { AgentHub } from "./agent.js";
import type { SyncHub } from "./sync.js";
import type { BlobPush } from "./blobs.js";
import type { ContainerPush } from "./containers.js";
import { overfull, pingsOf } from "./pacing.js";
import { SocketRequests } from "./requests.js";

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
/**
 * How many sockets one account may hold open at once.
 *
 * Every budget on this transport is per connection — the write window in `requests.ts`, the one
 * catch-up in `containers.ts`, the fetch queue in `blobs.ts` — and a connection was free: the upgrade
 * is a GET with no bearer, so it counted against an address's read budget and nothing else, and one
 * access token could open as many sockets as it liked and multiply every per-connection budget by
 * that number. This is the multiplier's bound. Per account rather than per address on purpose: the
 * address is one forged `X-Forwarded-For` away from unlimited and one proxy away from shared
 * (`config.ts`, `LOGIN_RATE_LIMIT`), and the account is the credential the socket actually presents.
 * Scoped render tokens count under the account that issued them. Thirty-two is a browser's worth of
 * tabs plus the desktop app's windows plus a queue of exports, with room; a person never reaches it,
 * and a script that does is told to wait.
 */
const socketsPerAccount = 32;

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
    /** `compress: false` for bytes that are compressed already, which permessage-deflate cannot shrink. */
    sendBinary(frame: Uint8Array, options?: { compress?: boolean }): void;
    close(code: number, reason: string): void;
}

/**
 * A plugin service's socket (D9). It has no user, no subscriptions and no presence: it exists only to
 * receive the events its manifest asked for, filtered to the container types it owns. Kept a separate
 * type from {@link Connection} on purpose — the compiler then refuses to hand a service to anything
 * that resolves a user's ACL.
 */
export interface ServiceConnection {
    readonly socket: WebSocket;
    readonly clientId: string;
    readonly service: ServicePrincipal;
    sendRaw(message: unknown): void;
    close(code: number, reason: string): void;
}

export class ConnectionRegistry {
    private readonly byUser = new Map<string, Set<Connection>>();
    private readonly serviceConnections = new Set<ServiceConnection>();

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

    addService(connection: ServiceConnection): void {
        this.serviceConnections.add(connection);
    }

    removeService(connection: ServiceConnection): void {
        this.serviceConnections.delete(connection);
    }

    forUser(userId: string): readonly Connection[] {
        return [...(this.byUser.get(userId) ?? [])];
    }

    /**
     * Closes every socket belonging to one account, immediately.
     *
     * Called when the answer to "may this account do anything at all" changes — an administrator
     * disabling it, or every session being revoked. A socket authenticates once and then lives for as
     * long as the tab is open, so without this the revocation reached every request the account could
     * make *except* the ones it was already making: sync, presence, notifications and the agent all
     * carried on over the open connection. The expiry check in the gateway's heartbeat bounds that to
     * one access-token lifetime on its own; this is what makes it immediate.
     */
    closeUser(userId: string, reason: string): number {
        const open = this.forUser(userId);
        for (const connection of open) {
            connection.close(wsCloseCodes.unauthorized, reason);
        }
        return open.length;
    }

    /** **User connections only.** Service sockets are reached through {@link services}. */
    all(): readonly Connection[] {
        return [...this.byUser.values()].flatMap((set) => [...set]);
    }

    services(): readonly ServiceConnection[] {
        return [...this.serviceConnections];
    }

    get size(): number {
        let total = this.serviceConnections.size;
        for (const set of this.byUser.values()) {
            total += set.size;
        }
        return total;
    }
}

/**
 * The render token's narrowing, for the two frames that name no container (ADR 0006).
 *
 * A render token is an ordinary access token with one container in it, minted so a headless browser
 * can photograph that container — and handed to a page which then mounts that container's plugin, so
 * it lives by design where untrusted code can read it. Everything written before these frames
 * narrows it: `enforceScope` allows only GETs naming its container, {@link SyncHub.subscribe} allows
 * only that container's documents, {@link SyncHub.update} allows no write at all, and the agent and
 * notify channels refuse it outright.
 *
 * `containersSince` and `blobFetch` were added afterwards and asked only *who* the connection belongs
 * to. Between them that is the whole account — the first is the readable set by construction, the
 * second reads any file that set can reach — through the one credential in the system that is handed
 * to code the platform did not write. It was reachable without opening anything: the export page's
 * own shell holds this socket.
 *
 * **Refused, not narrowed**, for both. A narrower rule exists for `blobFetch` (the pairs naming the
 * scoped container) and not for `containersSince`, and an export has never sent either — a render
 * loads a page, and the page reads one container. This is a door with nothing behind it, which is the
 * kind to close rather than to fit with a smaller lock.
 *
 * `request` was refused here too until it became how a page reads its container at all (ADR 0138). It
 * is narrowed now instead, per operation, in `requests.ts`: reads only, naming the scoped container
 * and nothing else — the rule `enforceScope` applies to a URL, applied to a frame's ids.
 */
function refuseIfScoped(connection: Connection, replyTo?: string): boolean {
    if (!connection.principal.scope) {
        return false;
    }
    connection.send({
        channel: "system",
        type: "error",
        code: "forbidden",
        message: "This session is scoped to a single container",
        // Echoed when the frame had a correlation id, so a caller waiting on `request` is refused
        // rather than left holding a promise nothing will ever settle.
        ...(replyTo !== undefined && { replyTo })
    });
    return true;
}

export async function registerWebSocketGateway(
    app: FastifyInstance,
    registry: ConnectionRegistry,
    sync: SyncHub,
    agent: AgentHub,
    containers: ContainerPush,
    blobs: BlobPush
): Promise<void> {
    app.get("/api/ws", { websocket: true }, (socket, request) => {
        const log = request.log.child({ scope: "ws" });
        let connection: Connection | undefined;
        let service: ServiceConnection | undefined;
        let requests: SocketRequests | undefined;
        /*
         * The hello being verified, for a frame that arrived behind it.
         *
         * A client sends its first container reads in the same flight as its hello (ADR 0138), so the
         * tree's listing is not a round trip behind the welcome. Verifying the hello takes a token check
         * and a database read, and frames are handled as they arrive, so without this a read sent a
         * moment after the hello would find no connection and close the socket. It waits instead, and
         * is refused exactly as before if the hello failed.
         */
        let handshake: Promise<void> | undefined;

        /**
         * The sync channel, **in the order the client sent it**.
         *
         * Every frame used to start a task of its own, and two consecutive frames then raced each
         * other through the database: an `update` waits on two round trips before it applies, a
         * `subscribe` on one before it exports, so a client that flushed an edit and re-subscribed in
         * the same breath was answered with a snapshot from before its own edit — which nothing
         * delivered afterwards, since the fan-out of an update skips the connection it came from. The
         * shell does exactly that whenever a container is remounted over an open lease, and the edit
         * it lost was a card dropped into a table cell: gone from the page it left, and never in the
         * cell (`e2e/documents.spec.ts`, measured 2026-09-02 at about one drop in eight).
         *
         * One chain per socket rather than per document: `reauth` changes what every later frame is
         * allowed to do, and the `unsubscribe` and `subscribe` that follow a flush are about the same
         * document anyway. Ping and the agent channel stay outside it — a heartbeat should not queue
         * behind an export, and a turn runs for seconds.
         */
        let ordered: Promise<void> = Promise.resolve();
        const inOrder = (work: () => Promise<void> | void): void => {
            ordered = ordered.then(work).catch((error: unknown) => {
                log.error({ err: error }, "a sync frame failed");
            });
        };

        /*
         * Every frame this socket is sent passes the buffer ceiling first. The pushes check it between
         * frames as well, but live frames are not paced at all, and a peer that has stopped reading
         * must not be able to make this process hold everybody's typing for it indefinitely.
         */
        const sendRaw = (message: unknown) => {
            if (socket.readyState === socket.OPEN && !overfull(socket, log, connection?.principal.userId)) {
                socket.send(JSON.stringify(message));
            }
        };
        const sendBinary = (frame: Uint8Array, options: { compress?: boolean } = {}) => {
            if (socket.readyState === socket.OPEN && !overfull(socket, log, connection?.principal.userId)) {
                socket.send(frame, { binary: true, ...(options.compress === false && { compress: false }) });
            }
        };

        const fail = (code: number, reason: string) => {
            sendRaw({ channel: "system", type: "error", code: String(code), message: reason });
            socket.close(code, reason);
        };

        const handshakeTimer = setTimeout(() => {
            if (!connection && !service) {
                log.debug("closing socket: no hello frame");
                fail(wsCloseCodes.handshakeFailed, "Handshake timeout");
            }
        }, handshakeTimeoutMs);

        const heartbeat = setInterval(() => {
            // The credential's own lifetime, enforced on the one connection that outlives the request
            // it was authenticated by. The client refreshes well before this and says so with a
            // `reauth` frame; a client that does not is a client whose token has lapsed, and an
            // account disabled ten minutes ago must not still be reading over a socket it opened
            // yesterday. This is the bound — `ConnectionRegistry.closeUser` is the immediate case.
            const expiresAt = connection?.principal.expiresAt ?? 0;
            if (connection && expiresAt > 0 && Date.now() >= expiresAt) {
                log.debug({ userId: connection.principal.userId }, "closing socket: access token expired");
                connection.close(wsCloseCodes.unauthorized, "Access token expired");
                return;
            }
            if (overfull(socket, log, connection?.principal.userId)) {
                return;
            }
            // Alive means a pong carrying a nonce this server sent since the last beat — the
            // heartbeat's own or a push's. An unsolicited pong proves nothing and counts for nothing
            // (security review 2026-09-17, M4); see `Pings` in `pacing.ts`.
            if (!pingsOf(socket).beat()) {
                log.debug({ userId: connection?.principal.userId }, "closing socket: heartbeat missed");
                socket.terminate();
            }
        }, heartbeatIntervalMs);

        socket.on("message", (raw, isBinary) => {
            if (isBinary) {
                if (!connection) {
                    // Includes service sockets: a service does not hold CRDT documents, it uses the
                    // REST API. Accepting binary from one would be a second, unguarded write path.
                    fail(wsCloseCodes.handshakeFailed, "Hello expected first");
                    return;
                }
                const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array(raw as Buffer);
                const owner = connection;
                inOrder(() => sync.update(owner, bytes));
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
                if (message.type === "serviceHello") {
                    if (connection || service) {
                        sendRaw({
                            channel: "system",
                            type: "error",
                            code: "already_connected",
                            message: "Hello already received"
                        });
                        return;
                    }
                    const principal = await app.pluginRegistry.authenticateService(message.serviceToken);
                    if (!principal) {
                        fail(wsCloseCodes.unauthorized, "Invalid service token");
                        return;
                    }

                    clearTimeout(handshakeTimer);
                    service = {
                        socket,
                        clientId: message.clientId,
                        service: principal,
                        sendRaw,
                        close: (code, reason) => socket.close(code, reason)
                    };
                    registry.addService(service);
                    log.debug({ pluginId: principal.pluginId, clientId: message.clientId }, "service socket attached");
                    sendRaw({
                        channel: "system",
                        type: "serviceWelcome",
                        pluginId: principal.pluginId,
                        containerTypes: principal.containerTypes,
                        serverTime: new Date().toISOString()
                    });
                    return;
                }

                if (message.type === "hello") {
                    // Frames sent right behind the hello wait for it, not refused — see `handshake`.
                    let settle: () => void = () => {};
                    handshake = new Promise<void>((resolve) => (settle = resolve));
                    try {
                        if (connection || service) {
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
                        if (registry.forUser(principal.userId).length >= socketsPerAccount) {
                            log.warn(
                                { userId: principal.userId },
                                "socket refused: the account is at its connection cap"
                            );
                            fail(wsCloseCodes.tooManyConnections, "Too many open connections for this account");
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
                        requests = new SocketRequests(app, connection, () => connection!.principal, log);
                        log.debug({ userId: principal.userId, clientId: message.clientId }, "socket authenticated");
                        connection.send({
                            channel: "system",
                            type: "welcome",
                            userId: principal.userId,
                            serverTime: new Date().toISOString(),
                            // The service worker keys its plugin-asset cache on this.
                            pluginRegistryVersion: await app.pluginRegistry.registryVersion(),
                            // Said rather than left to be discovered: `refuseIfScoped` turns a copy
                            // request from this connection into an error frame, and a shell that reads
                            // from a copy (ADR 0135) should know not to ask rather than be told no.
                            ...(principal.scope && { scope: principal.scope.containerId })
                        });
                        return;
                    } finally {
                        settle();
                    }
                }

                if (service) {
                    // A service is not a user: subscribing, presence and reauth are all user
                    // concerns, and none of them has a meaning for a principal with no ACL.
                    if (message.type === "ping") {
                        service.sendRaw({ channel: "system", type: "pong" });
                        return;
                    }
                    sendRaw({
                        channel: "system",
                        type: "error",
                        code: "forbidden",
                        message: "A service connection accepts only ping"
                    });
                    return;
                }

                if (!connection && handshake) {
                    await handshake;
                }
                if (!connection) {
                    fail(wsCloseCodes.handshakeFailed, "Hello expected first");
                    return;
                }
                const owner = connection;

                switch (message.type) {
                    case "reauth":
                        inOrder(async () => {
                            // A refreshed token for the same account, and nothing else. The registry
                            // files a connection under the user it said hello as, so letting the
                            // principal become a different person leaves the socket in the wrong
                            // bucket — receiving the first account's notifications while
                            // authenticated as the second — and leaks the entry when it closes.
                            // Switching account is a new connection.
                            let refreshed: AuthPrincipal;
                            try {
                                refreshed = await verifyAccessToken(app.config, message.accessToken);
                            } catch {
                                fail(wsCloseCodes.unauthorized, "Invalid access token");
                                return;
                            }
                            if (refreshed.userId !== owner.principal.userId) {
                                fail(wsCloseCodes.unauthorized, "This socket belongs to another account");
                                return;
                            }
                            // Every subscription was authorised against the credential being
                            // replaced, and a render token narrows what this session may address.
                            // Re-subscribing is one frame; keeping a subscription the new credential
                            // never asked for is not.
                            if (refreshed.scope?.containerId !== owner.principal.scope?.containerId) {
                                sync.detach(owner);
                            }
                            owner.principal = refreshed;
                        });
                        return;
                    case "ping":
                        connection.send({ channel: "system", type: "pong" });
                        return;
                    case "request":
                        // A scoped session is narrowed per operation (`requests.ts`), as HTTP narrows
                        // it per route: it may read its own container and nothing else.
                        /*
                         * **Outside the ordered chain**, for the same reason the agent channel is:
                         * one write must not hold the heartbeat, a subscribe, or the next write
                         * behind it. Two writes from one client race here exactly as two `fetch`
                         * calls race — the caller awaits its promise, and that has always been what
                         * orders one write after another.
                         */
                        void requests?.run(message);
                        return;
                    case "cancel":
                        requests?.cancel(message.id);
                        return;
                    case "subscribe":
                        inOrder(() => sync.subscribe(owner, message));
                        return;
                    case "unsubscribe":
                        inOrder(() => sync.unsubscribe(owner, message));
                        return;
                    case "containersSince":
                        if (refuseIfScoped(owner)) {
                            return;
                        }
                        /*
                         * **Outside the ordered chain, on purpose.**
                         *
                         * A first copy is minutes of work. Put in the chain it would hold every
                         * later frame on this socket behind it — the heartbeat, a subscribe, the
                         * edit somebody is making while their machine copies — which is the exact
                         * stutter the push's backpressure exists to avoid, reintroduced one layer
                         * up. Nothing it does depends on frame order: every batch is an upsert
                         * keyed by id.
                         */
                        void containers.catchUp(owner, message.since, message.blobs === true);
                        return;
                    case "blobFetch":
                        if (refuseIfScoped(owner)) {
                            return;
                        }
                        /*
                         * Outside the ordered chain, for the same reason the catch-up is: a file is
                         * megabytes and a socket carries a person's typing. Nothing it does depends
                         * on the order of other frames — a blob is written down by whoever asked for
                         * it, once its last piece arrives.
                         */
                        void blobs.serve(owner, message);
                        return;
                    case "awareness":
                        inOrder(() => sync.presence(owner, message));
                        return;
                    case "agentSend":
                        // Runs for seconds. That is safe here because the agent channel is handled in
                        // a task of its own (the IIFE above), outside the sync chain, so a turn in
                        // progress does not stop the socket from reading the abort that ends it.
                        await agent.send(connection, message);
                        return;
                    case "agentAbort":
                        await agent.abort(connection, message.chatId);
                        return;
                    case "agentApprove":
                        await agent.approve(connection, message);
                        break;
                    case "agentFinalize":
                        await agent.finalize(connection, message.chatId);
                        return;
                    case "agentSteer":
                        await agent.steer(connection, message);
                        return;
                }
            })();
        });

        socket.on("close", () => {
            clearTimeout(handshakeTimer);
            clearInterval(heartbeat);
            if (connection) {
                requests?.forget();
                sync.detach(connection);
                registry.remove(connection);
                agent.detach();
                log.debug({ userId: connection.principal.userId }, "socket closed");
            }
            if (service) {
                registry.removeService(service);
                log.debug({ pluginId: service.service.pluginId }, "service socket closed");
            }
        });

        socket.on("error", (error) => {
            log.debug({ err: error }, "socket error");
        });
    });
}
