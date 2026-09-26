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
import { readChangedSchema } from "./launch-reads.js";
import {
    notificationEventSchema,
    notificationsClearedEventSchema,
    notificationsReadEventSchema
} from "./notifications.js";
import { pluginChangedSchema, serviceHelloSchema, serviceWelcomeSchema } from "./plugins.js";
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
 * One multiplexed WebSocket carries everything (Note.md D16). Messages are envelopes tagged with a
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
     * copy (ADR 0141) knows to read this one over HTTP instead, before asking and being refused.
     */
    scope: idSchema.optional()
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

export const serverErrorSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("error"),
    code: z.string(),
    message: z.string(),
    /** Echoes the id of the client message that caused it, when there was one. */
    replyTo: z.string().optional()
});

export const clientPingSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("ping")
});

export const serverPongSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("pong")
});

/**
 * What a socket write may ask for (ADR 0138) — **an allowlist, not a bridge**.
 *
 * The names are the route catalogue's own (`routes.ts`), so each one greps straight to the HTTP call
 * it stands for. Four of them, and the number is the point: these are the writes the shell makes
 * constantly, where a person is waiting and the connection is already open. Everything else — every
 * administrative route, every setting, every share — stays on HTTP, where it has always been and
 * where it costs nothing to leave it.
 *
 * The earlier design carried a method and a path and dispatched them through the router, which made
 * *every* write route on the instance reachable over a second transport with its own bookkeeping.
 * That is a much wider door than anything here needed, and it left the socket path carrying
 * HTTP-shaped concerns — content types, synthetic addresses — that had to be patched in one at a
 * time. Adding an operation here is a deliberate act with a schema and a test.
 */
export const socketWriteOps = ["containerCreate", "containerUpdate", "containerMove", "containerDelete"] as const;
export type SocketWriteOp = (typeof socketWriteOps)[number];

/**
 * A write, sent over the socket and answered by id (ADR 0138).
 *
 * The correlation id is the client's, because the client is the only side that has to match an answer
 * to a promise. {@link serverErrorSchema.replyTo} was written for this and had no sender for two
 * milestones; it is now one of the two ways a request is answered, the other being
 * {@link serverResponseSchema}.
 *
 * **The two answers mean different things, and the difference is load-bearing.** A `response` means
 * the operation ran — whatever status it carries, including a refusal. An `error` means it did not:
 * the server refuses before dispatching or not at all. That is what lets a client fall back to HTTP
 * on an `error` without any risk of making the write twice, and it is a rule the server has to keep
 * rather than a hint (`ws/requests.ts`).
 */
export const clientRequestSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("request"),
    /** The client's own id for this call. Echoed as `replyTo` on whatever answers it. */
    id: z.string().min(8).max(64),
    op: z.enum(socketWriteOps),
    /** The container the operation is about. Absent only for `containerCreate`, which makes one. */
    containerId: idSchema.optional(),
    /** The same body the matching HTTP route takes, validated against the same schema. */
    body: z.unknown().optional()
});

/**
 * "I am no longer waiting for that."
 *
 * **Cooperative, and weaker than closing an HTTP connection** — which is the trade this channel makes.
 * The server checks between steps and drops an answer whose caller has gone, but a write already
 * committed stays committed. That is acceptable because the long cancellable reads are the ones that
 * stopped existing when reads became local: what is left is a write somebody asked for on purpose,
 * and cancelling one has never meant undoing it.
 */
export const clientCancelSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("cancel"),
    id: z.string().min(8).max(64)
});

/** The answer to a {@link clientRequestSchema}: the operation ran, and this is what it said. */
export const serverResponseSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("response"),
    /** The `id` of the request this answers. */
    replyTo: z.string(),
    status: z.number().int().min(100).max(599),
    /** The route's own JSON. Absent for a `204`, which is what a delete answers. */
    body: z.unknown().optional()
});

export const clientMessageSchema = z.discriminatedUnion("type", [
    clientHelloSchema,
    serviceHelloSchema,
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
    serverReauthRequiredSchema,
    serverErrorSchema,
    serverPongSchema,
    serverResponseSchema,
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
    readChangedSchema,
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
    tooManyConnections: 4004
} as const;
