import { z } from "zod";
import {
    clientAgentAbortSchema,
    clientAgentApproveSchema,
    clientAgentFinalizeSchema,
    clientAgentSendSchema,
    serverAgentEventSchema,
    serverApprovalAnsweredSchema,
    serverApprovalRequestedSchema
} from "./agent.js";
import { idSchema } from "./ids.js";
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
    pluginRegistryVersion: z.number().int().nonnegative()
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

/**
 * The methods a socket request may use — **writes, and nothing else** (ADR 0138).
 *
 * `GET` is deliberately absent. Reads are answered from the client's own store since ADR 0135, so a
 * read over the socket would be a third way of asking for something the shell already has; and the
 * ones that are left are the large ones — a document's text, a blob's bytes, a plugin's bundle —
 * which is exactly the traffic a frame budget under `maxPayload` cannot carry and HTTP handles
 * without being asked to. Keeping the verb list to writes is what bounds a frame to something a
 * person typed.
 */
export const socketRequestMethods = ["POST", "PUT", "PATCH", "DELETE"] as const;
export type SocketRequestMethod = (typeof socketRequestMethods)[number];

/**
 * A write, sent over the socket and answered by id (ADR 0138).
 *
 * The correlation id is the client's, because the client is the only side that has to match an answer
 * to a promise. {@link serverErrorSchema.replyTo} was written for this and had no sender for two
 * milestones; it is now one of the two ways a request is answered, the other being
 * {@link serverResponseSchema}.
 *
 * The path is the route, spelled the way HTTP spells it. It is not a route *name* from the catalogue
 * (`routes.ts`) because the server dispatches it through the same stack an HTTP request goes through
 * — same hooks, same validation, same rate limit, same ACL — and that stack takes a URL. Building the
 * URL is still the catalogue's job on the client side; nothing here should ever be hand-written.
 */
export const clientRequestSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("request"),
    /** The client's own id for this call. Echoed as `replyTo` on whatever answers it. */
    id: z.string().min(8).max(64),
    method: z.enum(socketRequestMethods),
    /**
     * An absolute API path, query string included. Constrained here rather than at the handler so
     * that a frame which could never be dispatched is refused by the protocol: `/api/auth/*` is
     * excluded because those routes are about establishing a session and read the refresh cookie,
     * which a socket does not carry — a socket is authenticated by the credential it already holds.
     */
    path: z
        .string()
        .min(5)
        .max(2048)
        .refine((value) => value.startsWith("/api/"), { message: "path must be under /api/" })
        .refine((value) => !value.startsWith("/api/auth/"), { message: "auth routes are not on the socket" }),
    /** JSON, as the route's own schema describes it. Absent for a bodiless call such as a delete. */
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

/** The answer to a {@link clientRequestSchema}. A failure arrives as {@link serverErrorSchema}. */
export const serverResponseSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("response"),
    /** The `id` of the request this answers. */
    replyTo: z.string(),
    status: z.number().int().min(100).max(599),
    /** The route's own JSON. Absent for a `204`, and for a route that answers with nothing. */
    body: z.unknown().optional()
});

export const serverPongSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("pong")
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
    presenceUpdateSchema,
    clientAgentSendSchema,
    clientAgentAbortSchema,
    clientAgentFinalizeSchema,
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
    presenceStateSchema,
    presenceLeftSchema,
    containerChangedSchema,
    pluginChangedSchema,
    notificationEventSchema,
    notificationsReadEventSchema,
    notificationsClearedEventSchema,
    serverAgentEventSchema,
    serverApprovalRequestedSchema,
    serverApprovalAnsweredSchema
]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;
export type ServerMessage = z.infer<typeof serverMessageSchema>;
export type ClientHello = z.infer<typeof clientHelloSchema>;
export type ClientRequest = z.infer<typeof clientRequestSchema>;
export type ServerResponse = z.infer<typeof serverResponseSchema>;
export type ServerWelcome = z.infer<typeof serverWelcomeSchema>;

/** WebSocket close codes Note assigns meaning to, above the reserved 4000 boundary. */
export const wsCloseCodes = {
    /** The hello frame never arrived, or was invalid. */
    handshakeFailed: 4001,
    /** The token was rejected, or a `reauthRequired` went unanswered. */
    unauthorized: 4002,
    /** Server is shutting down; reconnect with backoff. */
    goingAway: 4003
} as const;
