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

export const serverPongSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("pong")
});

export const clientMessageSchema = z.discriminatedUnion("type", [
    clientHelloSchema,
    serviceHelloSchema,
    clientReauthSchema,
    clientPingSchema,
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
