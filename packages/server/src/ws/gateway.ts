import { clientMessageSchema, wsCloseCodes, type ClientMessage, type ServerMessage } from "@note/protocol";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { RawData, WebSocket } from "ws";
import type { AuthPrincipal, ServicePrincipal } from "../auth/principal.js";
import { verifyAccessToken } from "../auth/tokens.js";
import type { AgentHub } from "./agent.js";
import type { SyncHub } from "./sync.js";
import type { BlobPush } from "./blobs.js";
import type { ContainerPush } from "./containers.js";
import {
    BadFrames,
    byteLengthOf,
    closePolicy,
    closeTooBig,
    PresenceBudget,
    preHelloTextBytes,
    requestIdOf,
    textFrameBytes
} from "./frame-guard.js";
import { overfull, pingsOf } from "./pacing.js";
import { SocketRequests } from "./requests.js";
import { serviceChangesSince } from "./service-catch-up.js";

/**
 * The single multiplexed socket. One authenticated connection carries `system`, `sync`,
 * `presence`, `notify` and `agent`; JSON frames are the control plane and binary frames carry CRDT
 * payloads.
 *
 * Authentication is by access token in the first frame, never by cookie: a cookie would make the
 * socket subject to cross-site request forgery, and the upgrade request cannot carry a bearer header.
 */

/** No hello within this window and the socket is closed. Keeps unauthenticated sockets cheap. */
const handshakeTimeoutMs = 20_000;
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

/** A user's authenticated socket, as the hubs see it. */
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
 * A plugin service's socket. It has no user, no subscriptions and no presence: it exists only to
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

/** How long {@link ConnectionRegistry.resyncAll} spreads its closes over. */
const resyncSpreadMs = 5_000;

/** Every socket on this instance: user connections by account, and plugin service connections. */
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

    /**
     * Asks every person's socket on this instance to reconnect and catch up (`wsCloseCodes.resync`),
     * because frames meant for them may have been lost on the bus since `since` (see `BusGap`).
     *
     * **Spread over `spreadMs`, not all at once**: every tab on the instance reconnects, relists what
     * it has open and asks for the feed, and a Redis blip is exactly when every instance does this
     * together. A socket that has gone by its turn is skipped. The reason is computed at the moment of
     * closing, so it counts the wait as well.
     *
     * Not a render token's socket: it may not ask for a catch-up, and its documents are resynced on
     * this side already. A plugin service's is asked too: its SDK reconnects and asks
     * `serviceCatchUp` for the `containerChanged` frames it missed (`service-catch-up.ts`), and an SDK
     * too old to ask still reconciles in its `onReady` (2026-12-14). Returns how many were asked.
     */
    resyncAll(since: number | undefined, spreadMs = resyncSpreadMs): number {
        const asked: { socket: WebSocket; close(code: number, reason: string): void }[] = [
            ...this.all().filter((connection) => !connection.principal.scope),
            ...this.services()
        ];
        for (const connection of asked) {
            const timer = setTimeout(() => {
                if (connection.socket.readyState === connection.socket.OPEN) {
                    const lostMs = since === undefined ? "" : String(Math.max(0, Math.ceil(Date.now() - since)));
                    connection.close(wsCloseCodes.resync, lostMs);
                }
            }, Math.random() * spreadMs);
            timer.unref?.();
        }
        return asked.length;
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

/** What the gateway hands frames to. One object, so the per-frame handlers below take two arguments. */
interface GatewayDeps {
    app: FastifyInstance;
    registry: ConnectionRegistry;
    sync: SyncHub;
    agent: AgentHub;
    containers: ContainerPush;
    blobs: BlobPush;
}

/**
 * One socket's state, shared by the handlers for its frames.
 *
 * `connection` and `service` are set at most once each, by the hello that authenticates the socket,
 * and never both; that hello also sets `requests`. `handshake` is replaced by every hello frame,
 * including a second one that is refused, and `handshakeTimer` is set by the caller right after
 * {@link openSession}. Everything else is fixed when the socket opens.
 */
interface SocketSession {
    readonly socket: WebSocket;
    readonly log: FastifyBaseLogger;
    connection?: Connection;
    service?: ServiceConnection;
    requests?: SocketRequests;
    /*
     * The hello being verified, for a frame that arrived behind it.
     *
     * A client sends its first container reads in the same flight as its hello (ADR 0138), so the
     * tree's listing is not a round trip behind the welcome. Verifying the hello takes a token check
     * and a database read, and frames are handled as they arrive, so without this a read sent a
     * moment after the hello would find no connection and close the socket. It waits instead, and
     * is refused exactly as before if the hello failed.
     */
    handshake?: Promise<void>;
    /** Closes a socket that has not said hello in time; cleared by the hello that does. */
    handshakeTimer?: ReturnType<typeof setTimeout>;
    /** A service socket has asked its one `serviceCatchUp`. */
    serviceCaughtUp?: boolean;
    /** This socket's frames the server could not use, signed in; too many and it is closed. */
    readonly badFrames: BadFrames;
    /** This socket's `awareness` budget; a frame past it is dropped. */
    readonly presence: PresenceBudget;
    /** Queues work on the socket's ordered sync chain (see {@link openSession}). */
    inOrder(work: () => Promise<void> | void): void;
    sendRaw(message: unknown): void;
    sendBinary(frame: Uint8Array, options?: { compress?: boolean }): void;
    /** An error frame, then the close. */
    fail(code: number, reason: string): void;
}

/** Mounts `/api/ws`: every socket gets a session, a handshake deadline and a heartbeat. */
export async function registerWebSocketGateway(
    app: FastifyInstance,
    registry: ConnectionRegistry,
    sync: SyncHub,
    agent: AgentHub,
    containers: ContainerPush,
    blobs: BlobPush
): Promise<void> {
    const deps: GatewayDeps = { app, registry, sync, agent, containers, blobs };
    app.get("/api/ws", { websocket: true }, (socket, request) => {
        const session = openSession(socket, request.log.child({ scope: "ws" }));

        session.handshakeTimer = setTimeout(() => {
            if (!session.connection && !session.service) {
                session.log.debug("closing socket: no hello frame");
                session.fail(wsCloseCodes.handshakeFailed, "Handshake timeout");
            }
        }, handshakeTimeoutMs);

        const heartbeat = setInterval(() => beat(session), heartbeatIntervalMs);

        socket.on("message", (raw, isBinary) => onFrame(deps, session, raw, isBinary));

        socket.on("close", () => {
            clearTimeout(session.handshakeTimer);
            clearInterval(heartbeat);
            const { connection, service } = session;
            if (connection) {
                session.requests?.forget();
                sync.detach(connection);
                registry.remove(connection);
                agent.detach();
                session.log.debug({ userId: connection.principal.userId }, "socket closed");
            }
            if (service) {
                registry.removeService(service);
                session.log.debug({ pluginId: service.service.pluginId }, "service socket closed");
            }
        });

        socket.on("error", (error) => {
            session.log.debug({ err: error }, "socket error");
        });
    });
}

/** A new socket's session: nobody authenticated yet, an empty ordered chain, and its send paths. */
function openSession(socket: WebSocket, log: FastifyBaseLogger): SocketSession {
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
    const session: SocketSession = {
        socket,
        log,
        badFrames: new BadFrames(),
        presence: new PresenceBudget(),
        inOrder(work) {
            ordered = ordered.then(work).catch((error: unknown) => {
                log.error({ err: error }, "a sync frame failed");
            });
        },
        /*
         * Every frame this socket is sent passes the buffer ceiling first. The pushes check it between
         * frames as well, but live frames are not paced at all, and a peer that has stopped reading
         * must not be able to make this process hold everybody's typing for it indefinitely.
         */
        sendRaw(message) {
            if (socket.readyState === socket.OPEN && !overfull(socket, log, session.connection?.principal.userId)) {
                socket.send(JSON.stringify(message));
            }
        },
        sendBinary(frame, options = {}) {
            if (socket.readyState === socket.OPEN && !overfull(socket, log, session.connection?.principal.userId)) {
                socket.send(frame, { binary: true, ...(options.compress === false && { compress: false }) });
            }
        },
        fail(code, reason) {
            session.sendRaw({ channel: "system", type: "error", code: String(code), message: reason });
            socket.close(code, reason);
        }
    };
    return session;
}

/** One heartbeat: the token's expiry, the buffer ceiling, then the pong the last beat asked for. */
function beat(session: SocketSession): void {
    const { connection, socket, log } = session;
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
}

/**
 * One frame off the socket. Binary is a CRDT update on the ordered chain; JSON is measured, parsed,
 * checked against the protocol and handled in a task of its own (see {@link textFrame}).
 */
function onFrame(deps: GatewayDeps, session: SocketSession, raw: RawData, isBinary: boolean): void {
    if (isBinary) {
        const connection = session.connection;
        if (!connection) {
            // Includes service sockets: a service does not hold CRDT documents, it uses the
            // REST API. Accepting binary from one would be a second, unguarded write path.
            session.fail(wsCloseCodes.handshakeFailed, "Hello expected first");
            return;
        }
        const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array(raw as Buffer);
        const owner = connection;
        session.inOrder(() => deps.sync.update(owner, bytes));
        return;
    }

    const message = textFrame(session, raw);
    if (message) {
        void handleMessage(deps, session, message);
    }
}

/**
 * A text frame as a message, or undefined when it was refused, dropped or closed the socket.
 *
 * **Measured before it is parsed** (security review 2026-12-14, H1; `frame-guard.ts`): a socket whose
 * hello has not been accepted may send {@link preHelloTextBytes}, a signed-in one HTTP's body limit.
 * Before the hello any frame the server cannot use closes the socket — it was answered `bad_frame` and
 * kept until the handshake timer, which let one socket parse frame after frame. Signed in, such a
 * frame is refused and counted, and enough of them close the socket too.
 */
function textFrame(session: SocketSession, raw: RawData): ClientMessage | undefined {
    const signedIn = Boolean(session.connection || session.service);
    const size = byteLengthOf(raw);
    if (size > (signedIn ? textFrameBytes : preHelloTextBytes)) {
        if (!signedIn) {
            session.fail(closeTooBig, "Frame too large before hello");
            return undefined;
        }
        // Named when it is a request, so its caller hears that nothing ran.
        refuseFrame(session, "too_large", `A text frame may carry at most ${textFrameBytes} bytes`, requestIdOf(raw));
        return undefined;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw.toString());
    } catch {
        session.fail(wsCloseCodes.handshakeFailed, "Malformed frame");
        return undefined;
    }
    const result = clientMessageSchema.safeParse(parsed);
    if (!result.success) {
        if (!signedIn) {
            session.fail(wsCloseCodes.handshakeFailed, "Unrecognised message");
        } else if (!isAwareness(parsed)) {
            refuseFrame(session, "bad_frame", "Unrecognised message");
        }
        // A presence state over its size is dropped like one over its rate: nothing to answer.
        return undefined;
    }
    if (result.data.type === "awareness" && !session.presence.spend(size)) {
        return undefined;
    }
    return result.data;
}

/** Whether a frame that failed the protocol was meant as presence, which is dropped rather than refused. */
function isAwareness(parsed: unknown): boolean {
    return typeof parsed === "object" && parsed !== null && (parsed as { type?: unknown }).type === "awareness";
}

/** An error frame for a frame the server could not use, counted; past the allowance, the close. */
function refuseFrame(session: SocketSession, code: string, message: string, replyTo?: string): void {
    session.sendRaw({ channel: "system", type: "error", code, message, ...(replyTo !== undefined && { replyTo }) });
    if (session.badFrames.add()) {
        session.log.debug({ userId: session.connection?.principal.userId }, "closing socket: too many bad frames");
        session.fail(closePolicy, "Too many frames the server could not use");
    }
}

/** A parsed frame: a hello of either kind, a service's ping, or — once authenticated — a user's frame. */
async function handleMessage(deps: GatewayDeps, session: SocketSession, message: ClientMessage): Promise<void> {
    if (message.type === "serviceHello") {
        await acceptService(deps, session, message);
        return;
    }

    if (message.type === "hello") {
        await acceptHello(deps, session, message);
        return;
    }

    if (session.service) {
        await serviceFrame(deps, session, session.service, message);
        return;
    }

    if (!session.connection && session.handshake) {
        await session.handshake;
    }
    if (!session.connection) {
        session.fail(wsCloseCodes.handshakeFailed, "Hello expected first");
        return;
    }
    await userFrame(deps, session, session.connection, message);
}

/**
 * A frame from a plugin service: a ping, answered with the feed's position, or its one
 * `serviceCatchUp`. A service is not a user: subscribing, presence and reauth are all user concerns,
 * and none of them has a meaning for a principal with no ACL.
 */
async function serviceFrame(
    deps: GatewayDeps,
    session: SocketSession,
    service: ServiceConnection,
    message: ClientMessage
): Promise<void> {
    if (message.type === "ping") {
        service.sendRaw({ channel: "system", type: "pong", ...(await feedPosition(deps)) });
        return;
    }
    if (message.type === "serviceCatchUp" && !session.serviceCaughtUp) {
        // Once per socket: a catch-up is a reconnect's, and a socket reconnects once.
        session.serviceCaughtUp = true;
        await serviceCatchUp(deps, session, service, message);
        return;
    }
    session.sendRaw({
        channel: "system",
        type: "error",
        code: "forbidden",
        message: "A service connection accepts only ping and one serviceCatchUp"
    });
}

/** Answers a service's `serviceCatchUp` with the changes it missed, or an error frame it can log. */
async function serviceCatchUp(
    deps: GatewayDeps,
    session: SocketSession,
    service: ServiceConnection,
    message: Extract<ClientMessage, { type: "serviceCatchUp" }>
): Promise<void> {
    try {
        const answer = await serviceChangesSince(
            { db: deps.app.db, acl: deps.app.aclService, settleMs: deps.app.config.CHANGE_SETTLE_SECONDS * 1000 },
            service.service,
            message
        );
        session.log.info(
            { pluginId: service.service.pluginId, since: message.since, changes: answer.changes.length },
            "service caught up"
        );
        service.sendRaw(answer);
    } catch (error) {
        session.log.error({ err: error, pluginId: service.service.pluginId }, "service catch-up failed");
        session.sendRaw({ channel: "system", type: "error", code: "internal", message: "Catch-up failed" });
    }
}

/** The error frame for a second hello on a socket that already has one. */
function alreadyConnected(session: SocketSession): void {
    session.sendRaw({
        channel: "system",
        type: "error",
        code: "already_connected",
        message: "Hello already received"
    });
}

/** `serviceHello`: a plugin service's token, checked, and the socket filed as that service's. */
async function acceptService(
    deps: GatewayDeps,
    session: SocketSession,
    message: Extract<ClientMessage, { type: "serviceHello" }>
): Promise<void> {
    if (session.connection || session.service) {
        alreadyConnected(session);
        return;
    }
    const principal = await deps.app.pluginRegistry.authenticateService(message.serviceToken);
    if (!principal) {
        session.fail(wsCloseCodes.unauthorized, "Invalid service token");
        return;
    }

    clearTimeout(session.handshakeTimer);
    const socket = session.socket;
    session.service = {
        socket,
        clientId: message.clientId,
        service: principal,
        sendRaw: session.sendRaw,
        close: (code, reason) => socket.close(code, reason)
    };
    deps.registry.addService(session.service);
    session.log.debug({ pluginId: principal.pluginId, clientId: message.clientId }, "service socket attached");
    session.sendRaw({
        channel: "system",
        type: "serviceWelcome",
        pluginId: principal.pluginId,
        containerTypes: principal.containerTypes,
        serverTime: new Date().toISOString(),
        ...(await feedPosition(deps))
    });
}

/**
 * `hello`: an access token, checked against the account and its connection cap, and the socket
 * filed as that person's. Frames sent right behind the hello wait for it, not refused — see
 * {@link SocketSession.handshake}.
 */
async function acceptHello(
    deps: GatewayDeps,
    session: SocketSession,
    message: Extract<ClientMessage, { type: "hello" }>
): Promise<void> {
    let settle: () => void = () => {};
    session.handshake = new Promise<void>((resolve) => (settle = resolve));
    try {
        if (session.connection || session.service) {
            alreadyConnected(session);
            return;
        }
        let principal: AuthPrincipal;
        try {
            principal = await verifyAccessToken(deps.app.config, message.accessToken);
        } catch {
            session.fail(wsCloseCodes.unauthorized, "Invalid access token");
            return;
        }
        const user = await deps.app.authService.findUser(principal.userId);
        if (!user) {
            session.fail(wsCloseCodes.unauthorized, "Account is no longer active");
            return;
        }
        if (deps.registry.forUser(principal.userId).length >= socketsPerAccount) {
            session.log.warn({ userId: principal.userId }, "socket refused: the account is at its connection cap");
            session.fail(wsCloseCodes.tooManyConnections, "Too many open connections for this account");
            return;
        }

        const connection = fileConnection(deps, session, message, principal, user.displayName);
        connection.send({
            channel: "system",
            type: "welcome",
            userId: principal.userId,
            serverTime: new Date().toISOString(),
            // The service worker keys its plugin-asset cache on this.
            pluginRegistryVersion: await deps.app.pluginRegistry.registryVersion(),
            // Said rather than left to be discovered: `refuseIfScoped` turns a copy
            // request from this connection into an error frame, and a shell that reads
            // from a copy (ADR 0135) should know not to ask rather than be told no.
            ...(principal.scope && { scope: principal.scope.containerId }),
            ...(await resumePosition(deps, connection))
        });
    } finally {
        settle();
    }
}

/**
 * Files an authenticated socket as this person's: the handshake timer cleared, the connection made,
 * registered and given its request handler. Returns the connection, not yet welcomed.
 */
function fileConnection(
    deps: GatewayDeps,
    session: SocketSession,
    message: Extract<ClientMessage, { type: "hello" }>,
    principal: AuthPrincipal,
    displayName: string
): Connection {
    clearTimeout(session.handshakeTimer);
    const socket = session.socket;
    const connection: Connection = {
        socket,
        clientId: message.clientId,
        displayName,
        principal,
        subscriptions: new Set(),
        send: session.sendRaw,
        sendRaw: session.sendRaw,
        sendBinary: session.sendBinary,
        close: (code, reason) => socket.close(code, reason)
    };
    session.connection = connection;
    deps.registry.add(connection);
    session.requests = new SocketRequests(deps.app, connection, () => session.connection!.principal, session.log);
    session.log.debug({ userId: principal.userId, clientId: message.clientId }, "socket authenticated");
    return connection;
}

/**
 * The feed position a socket's owner resumes from after a drop (`ContainerPush.position`), as a field
 * to spread into `welcome` or `pong`. None for a scoped socket, which may not ask for a catch-up, and
 * none when the feed cannot answer: a missing position is a tab that relists, never a failed frame.
 */
async function resumePosition(deps: GatewayDeps, connection: Connection): Promise<{ position?: number }> {
    return connection.principal.scope ? {} : await feedPosition(deps);
}

/** The feed's settled position as a field to spread into a frame; none when the feed cannot answer. */
async function feedPosition(deps: GatewayDeps): Promise<{ position?: number }> {
    try {
        return { position: await deps.containers.position() };
    } catch {
        return {};
    }
}

/** A frame from an authenticated person, routed by type: ordered, outside the chain, or awaited. */
async function userFrame(
    deps: GatewayDeps,
    session: SocketSession,
    owner: Connection,
    message: ClientMessage
): Promise<void> {
    switch (message.type) {
        case "reauth":
            session.inOrder(() => reauthenticate(deps, session, owner, message.accessToken));
            return;
        case "ping":
            owner.send({ channel: "system", type: "pong", ...(await resumePosition(deps, owner)) });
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
            void session.requests?.run(message);
            return;
        case "cancel":
            session.requests?.cancel(message.id);
            return;
        case "subscribe":
            session.inOrder(() => deps.sync.subscribe(owner, message));
            return;
        case "unsubscribe":
            session.inOrder(() => deps.sync.unsubscribe(owner, message));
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
            void deps.containers.catchUp(owner, message.since, message.blobs === true);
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
            void deps.blobs.serve(owner, message);
            return;
        case "awareness":
            session.inOrder(() => deps.sync.presence(owner, message));
            return;
        case "agentSend":
        case "agentAbort":
        case "agentApprove":
        case "agentFinalize":
        case "agentSteer":
            await agentFrame(deps, owner, message);
            return;
    }
}

/** The agent channel's frames from a person. */
type AgentFrame = Extract<
    ClientMessage,
    { type: "agentSend" | "agentAbort" | "agentApprove" | "agentFinalize" | "agentSteer" }
>;

/** An agent-channel frame handed to the hub; the hub's own promise, for {@link userFrame} to await. */
function agentFrame(deps: GatewayDeps, owner: Connection, message: AgentFrame): Promise<void> {
    switch (message.type) {
        case "agentSend":
            // Runs for seconds. That is safe here because the agent channel is handled in
            // a task of its own (`onFrame`'s task), outside the sync chain, so a turn in
            // progress does not stop the socket from reading the abort that ends it.
            return deps.agent.send(owner, message);
        case "agentAbort":
            return deps.agent.abort(owner, message.chatId);
        case "agentApprove":
            return deps.agent.approve(owner, message);
        case "agentFinalize":
            return deps.agent.finalize(owner, message.chatId);
        case "agentSteer":
            return deps.agent.steer(owner, message);
    }
}

/** `reauth`: a refreshed access token for the same account, replacing the connection's principal. */
async function reauthenticate(
    deps: GatewayDeps,
    session: SocketSession,
    owner: Connection,
    accessToken: string
): Promise<void> {
    // A refreshed token for the same account, and nothing else. The registry
    // files a connection under the user it said hello as, so letting the
    // principal become a different person leaves the socket in the wrong
    // bucket — receiving the first account's notifications while
    // authenticated as the second — and leaks the entry when it closes.
    // Switching account is a new connection.
    let refreshed: AuthPrincipal;
    try {
        refreshed = await verifyAccessToken(deps.app.config, accessToken);
    } catch {
        session.fail(wsCloseCodes.unauthorized, "Invalid access token");
        return;
    }
    if (refreshed.userId !== owner.principal.userId) {
        session.fail(wsCloseCodes.unauthorized, "This socket belongs to another account");
        return;
    }
    // Every subscription was authorised against the credential being
    // replaced, and a render token narrows what this session may address.
    // Re-subscribing is one frame; keeping a subscription the new credential
    // never asked for is not.
    if (refreshed.scope?.containerId !== owner.principal.scope?.containerId) {
        deps.sync.detach(owner);
    }
    owner.principal = refreshed;
}
