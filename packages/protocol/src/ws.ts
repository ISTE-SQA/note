import { z } from "zod";
import {
    clientAgentAbortSchema,
    clientAgentApproveSchema,
    clientAgentFinalizeSchema,
    clientAgentSendSchema,
    clientAgentSteerSchema,
    serverAgentEventSchema,
    serverApprovalAnsweredSchema,
    serverApprovalRequestedSchema
} from "./agent.js";
import { idSchema } from "./ids.js";
import { blobSafetyChangedSchema } from "./blobs.js";
import { routes, type RouteName } from "./routes.js";
import { readChangedSchema, userChangedSchema } from "./launch-reads.js";
import {
    notificationEventSchema,
    notificationMutesChangedEventSchema,
    notificationsClearedEventSchema,
    notificationsReadEventSchema
} from "./notifications.js";
import {
    pluginChangedSchema,
    serviceCatchUpSchema,
    serviceChangesSchema,
    serviceHelloSchema,
    serviceWelcomeSchema
} from "./plugins.js";
import {
    containerChangedSchema,
    presenceLeftSchema,
    presenceStateSchema,
    presenceUpdateSchema,
    syncErrorSchema,
    syncSubscribeSchema,
    syncContainersSchema,
    syncBlobFetchSchema,
    syncBlobMissingSchema,
    syncBlobsSchema,
    syncContainersSinceSchema,
    syncSubscribedSchema,
    syncUnsubscribeSchema,
    syncUnsubscribedSchema
} from "./sync.js";

/**
 * One multiplexed WebSocket carries everything. Messages are envelopes tagged with a
 * channel; each channel owns its own payload union. Keeping it to a single socket means one auth
 * handshake, one reconnect/backoff path and one place where ordering is reasoned about.
 *
 * Milestone 0 defines the envelope and the `system` channel only. `sync`, `presence`, `notify` and
 * `agent` payloads land with the milestones that need them.
 */
export const wsChannels = ["system", "sync", "presence", "notify", "agent"] as const;
export type WsChannel = (typeof wsChannels)[number];

/** Sent by the client immediately after the socket opens; nothing else is accepted before it. */
export const clientHelloSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("hello"),
    accessToken: z.string(),
    /** Stable per browser tab. Used as the CRDT peer id namespace and for presence. */
    clientId: z.string().min(8).max(64)
});

export const serverWelcomeSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("welcome"),
    userId: idSchema,
    /** Server time, so clients can correct drift before stamping presence. */
    serverTime: z.iso.datetime(),
    /** Bumped whenever plugin assets change; the service worker uses it to invalidate its cache. */
    pluginRegistryVersion: z.number().int().nonnegative(),
    /**
     * The one container this connection may see, when it is a render token's (ADR 0006).
     *
     * Absent for an ordinary session, which is every connection a person holds. Present, it is the
     * client's own answer to a question it otherwise has to infer from which route it booted on:
     * **this socket will not be given a copy** — `containersSince` is refused outright for a scoped
     * principal rather than narrowed (`ws/gateway.ts`) — so a shell that reads containers out of a
     * copy (ADR 0135) knows to read this one over HTTP instead, before asking and being refused.
     */
    scope: idSchema.optional(),
    /**
     * Where the change feed stands, settled (ADR 0135 §6, 2026-12-14): every change past it is either
     * pushed to this socket live or is younger than the settle window. A tab whose socket drops asks
     * for `containersSince` this position when it is back, and hears what it missed as changes.
     *
     * Absent for a scoped connection, which may not ask, and from the desktop app's own process,
     * which catches its windows up itself. Optional, so an older server that sends none is a tab that
     * relists its open levels and nothing more, which is what it always did.
     */
    position: z.number().int().nonnegative().optional()
});

/**
 * The access token used for the socket expires like any other. Rather than dropping the connection,
 * the server asks for a fresh one and the client answers with `reauth`.
 */
export const serverReauthRequiredSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("reauthRequired")
});

export const clientReauthSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("reauth"),
    accessToken: z.string()
});

/**
 * What is left of the account's budget for this kind of call (ADR 0138): the socket's form of the
 * `x-ratelimit-limit`, `x-ratelimit-remaining` and `x-ratelimit-reset` headers HTTP sends on every
 * answer. A caller that paces itself — the desktop copy's walk — spends it rather than guessing.
 */
export const socketRateSchema = z.object({
    limit: z.number().int().nonnegative(),
    remaining: z.number().int().nonnegative(),
    /** Seconds until the window turns over and `remaining` is `limit` again. */
    resetSeconds: z.number().nonnegative()
});

export type SocketRate = z.infer<typeof socketRateSchema>;

export const serverErrorSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("error"),
    code: z.string(),
    message: z.string(),
    /** Echoes the id of the client message that caused it, when there was one. */
    replyTo: z.string().optional(),
    /** On a `rate_limited` refusal: the budget that refused it, and so when to ask again. */
    rate: socketRateSchema.optional()
});

export const clientPingSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("ping")
});

export const serverPongSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("pong"),
    /**
     * The feed's settled position again, as in `welcome`, so a tab open all day resumes from the last
     * quiet moment rather than from when it connected. Cached on the server for a few seconds.
     */
    position: z.number().int().nonnegative().optional()
});

/**
 * The container operations the socket carries (ADR 0138) — **an allowlist, named by the route catalogue**.
 *
 * Every read and write a person makes against containers goes over the socket, and only these: the
 * names are the route catalogue's own (`routes.ts`), so each greps straight to the HTTP route it shares
 * a handler with. A `GET` route is a read and may be asked again after a socket drops; anything else is
 * a write and is never sent twice by the transport. Administration, settings, sign-in, files and the
 * plugin services' own calls stay on HTTP — see ADR 0138 for why each of those is HTTP's.
 *
 * The first version of this list carried four writes, and before that the frame carried a method and a
 * path dispatched through the router, which made every route on the instance reachable over a second
 * transport. Adding an operation here is still a deliberate act: it needs an entry in the server's
 * registry (`http/operations.ts`), which is where its schemas and its handler come from.
 */
export const socketOps = [
    // Reads.
    "container",
    "containerBatch",
    "containerBlobs",
    "containerCanEmbed",
    "containerChildren",
    "containerContent",
    "containerContents",
    "containerRoots",
    "containerSecretsStatus",
    "containerShares",
    "containerSharing",
    "containerTrash",
    // The desktop copy's walk (ADR 0138, 2026-11-19): batched reads, large, and paced on the socket by
    // the server's answer budget rather than by HTTP's connection.
    "containerBlobsBatch",
    "containerChanges",
    "containerChildrenBatch",
    "containerCrdtBatch",
    "containerFirstCopy",
    "containerTexts",
    // Writes.
    "containerAclLeave",
    "containerAclSet",
    "containerCopyCreate",
    "containerCreate",
    "containerDelete",
    "containerExportCreate",
    "containerMirrorCreate",
    "containerMoveCreate",
    "containerPurgeCreate",
    "containerRestoreCreate",
    "containerSearchCreate",
    "containerTrashEmpty",
    "containerUpdate",
    "pluginRpcCreate"
] as const satisfies readonly RouteName[];
export type SocketOp = (typeof socketOps)[number];

const socketOpSet: ReadonlySet<string> = new Set(socketOps);

/** Whether a route is one the socket carries. */
export function isSocketOp(name: string): name is SocketOp {
    return socketOpSet.has(name);
}

/**
 * Whether an operation only reads — its route is a `GET`. A read that was sent and lost may be asked
 * again; a write may not, because it may have run.
 */
export function isSocketRead(op: SocketOp): boolean {
    return routes[op].method === "GET";
}

/**
 * An operation, sent over the socket and answered by id (ADR 0138).
 *
 * The correlation id is the client's, because the client is the only side that has to match an answer
 * to a promise. `params`, `query` and `body` are what the HTTP route would have read from its path,
 * its query string and its body — **as strings, for the first two**, exactly as a URL carries them, so
 * the route's own schema validates and coerces them the same way on either transport.
 *
 * **The two answers mean different things, and the difference is load-bearing.** A `response` means
 * the operation ran — whatever status it carries, including a refusal. An `error` means it did not:
 * the server refuses before dispatching or not at all. So a write whose answer was an `error` may be
 * made again, and one whose answer never came may not (`ws/requests.ts`).
 */
export const clientRequestSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("request"),
    /** The client's own id for this call. Echoed as `replyTo` on whatever answers it. */
    id: z.string().min(8).max(64),
    op: z.enum(socketOps),
    /** The route's path parameters — `{ id }` for every operation here that names something. */
    params: z.record(z.string(), z.string()).optional(),
    /** The route's query string, one string per key, as `URLSearchParams` would carry it. */
    query: z.record(z.string(), z.string()).optional(),
    /** The same body the matching HTTP route takes, validated against the same schema. */
    body: z.unknown().optional(),
    /**
     * The entity tag of the answer the caller holds, for a read (ADR 0216). Answered `304` with no body
     * when it still names the answer, which is the socket's `If-None-Match`.
     */
    ifNoneMatch: z.string().max(200).optional(),
    /** A write's `Idempotency-Key`, for the routes that honour one (plugin rpc, ADR 0042's outbox). */
    idempotencyKey: z.string().min(8).max(200).optional()
});

/**
 * "I am no longer waiting for that."
 *
 * **Cooperative, and as weak as closing an HTTP connection is for a handler that has started** — the
 * server drops an answer whose caller has gone, but a write already committed stays committed, and a
 * read already running runs to its end. Fastify does not abort a handler when its client goes either,
 * so this costs the same work an abandoned `fetch` did; what it saves is sending the answer.
 */
export const clientCancelSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("cancel"),
    id: z.string().min(8).max(64)
});

/**
 * The answer to a {@link clientRequestSchema}: the operation ran, and this is what it said.
 *
 * Carries `body` when the answer is small. A large one is sent as {@link serverResponsePartSchema}
 * frames followed by this one carrying the last piece as `text`; the caller joins the pieces and parses
 * them as the JSON the route would have sent. The pieces let a live frame — a keystroke's update — go
 * out between them rather than behind the whole answer (`ws/requests.ts`).
 */
export const serverResponseSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("response"),
    /** The `id` of the request this answers. */
    replyTo: z.string(),
    status: z.number().int().min(100).max(599),
    /** The route's own JSON. Absent for a `204` or a `304`, and for an answer sent in pieces. */
    body: z.unknown().optional(),
    /** The last piece of an answer sent in pieces: the JSON text, to be joined to the parts before it. */
    text: z.string().optional(),
    /** The weak entity tag of a read's answer, to be sent back as `ifNoneMatch` (ADR 0216). */
    etag: z.string().optional(),
    /** What is left of the budget this call spent. */
    rate: socketRateSchema.optional()
});

/** One piece of a large answer, ahead of the {@link serverResponseSchema} that ends it. */
export const serverResponsePartSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("responsePart"),
    replyTo: z.string(),
    text: z.string()
});

export const clientMessageSchema = z.discriminatedUnion("type", [
    clientHelloSchema,
    serviceHelloSchema,
    serviceCatchUpSchema,
    clientReauthSchema,
    clientPingSchema,
    clientRequestSchema,
    clientCancelSchema,
    syncSubscribeSchema,
    syncUnsubscribeSchema,
    syncContainersSinceSchema,
    syncBlobFetchSchema,
    presenceUpdateSchema,
    clientAgentSendSchema,
    clientAgentAbortSchema,
    clientAgentFinalizeSchema,
    clientAgentSteerSchema,
    clientAgentApproveSchema
]);

export const serverMessageSchema = z.discriminatedUnion("type", [
    serverWelcomeSchema,
    serviceWelcomeSchema,
    serviceChangesSchema,
    serverReauthRequiredSchema,
    serverErrorSchema,
    serverPongSchema,
    serverResponseSchema,
    serverResponsePartSchema,
    syncSubscribedSchema,
    syncUnsubscribedSchema,
    syncErrorSchema,
    syncContainersSchema,
    syncBlobsSchema,
    syncBlobMissingSchema,
    presenceStateSchema,
    presenceLeftSchema,
    containerChangedSchema,
    pluginChangedSchema,
    notificationEventSchema,
    notificationsReadEventSchema,
    notificationsClearedEventSchema,
    notificationMutesChangedEventSchema,
    blobSafetyChangedSchema,
    readChangedSchema,
    userChangedSchema,
    serverAgentEventSchema,
    serverApprovalRequestedSchema,
    serverApprovalAnsweredSchema
]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;
export type ServerMessage = z.infer<typeof serverMessageSchema>;
export type ClientHello = z.infer<typeof clientHelloSchema>;
export type ClientRequest = z.infer<typeof clientRequestSchema>;
export type ClientCancel = z.infer<typeof clientCancelSchema>;
export type ServerResponse = z.infer<typeof serverResponseSchema>;
export type ServerResponsePart = z.infer<typeof serverResponsePartSchema>;
export type ServerWelcome = z.infer<typeof serverWelcomeSchema>;

/** WebSocket close codes Note assigns meaning to, above the reserved 4000 boundary. */
export const wsCloseCodes = {
    /** The hello frame never arrived, or was invalid. */
    handshakeFailed: 4001,
    /** The token was rejected, or a `reauthRequired` went unanswered. */
    unauthorized: 4002,
    /** Server is shutting down; reconnect with backoff. */
    goingAway: 4003,
    /** The account already holds as many sockets as one account may. Reconnect with backoff. */
    tooManyConnections: 4004,
    /**
     * **Reconnect at once and catch up**: this instance may have missed frames meant for this socket
     * (2026-12-14). Sent when the fan-out bus between instances had a gap — Redis pub/sub delivers at
     * most once, so a row, a nudge, a notification or an agent frame another instance published while
     * the link was down never arrived — and a reconnect is what makes a client ask for what it missed.
     *
     * The reason, when it is digits, is **how many milliseconds ago frames may first have gone
     * missing**: a client resumes from a position it was told at least that long ago, rather than from
     * the last one, which may already count changes it never received. Empty when nobody can say.
     *
     * Plugin services' sockets are closed with it too: the SDK reconnects at once and asks
     * `serviceCatchUp` (`plugins.ts`) from the position it rewound to.
     */
    resync: 4005
} as const;
