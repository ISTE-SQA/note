import { z } from "zod";
import { idSchema } from "./ids.js";

/**
 * Push delivery to a phone (ADR 0211): a notification that reaches a device whose app is not running.
 *
 * **What Google sees is ciphertext.** A phone's app is woken by Firebase Cloud Messaging, which is a
 * relay run by somebody else, so the platform does not hand it a title. Every account has one
 * symmetric key, made by the platform the first time a device of that account registers and given to
 * each device it registers over the ordinary authenticated API. A push is sealed with it
 * (AES-256-GCM), and the device opens and draws it itself — it needs no connection of its own to
 * learn what the notification said, which is the point: a phone woken from Doze has seconds, and a
 * round trip to a server that may be slow or out of reach is not one of the things that fits in them.
 */

/** The platforms a device can register from. One today; an enum so a second is a decision. */
export const pushPlatformSchema = z.enum(["android"]);
export type PushPlatform = z.infer<typeof pushPlatformSchema>;

export const pushDeviceRegisterRequestSchema = z.object({
    platform: pushPlatformSchema,
    /** The FCM registration token. Opaque, and long: Google documents no ceiling, so this is generous. */
    token: z.string().min(1).max(4096),
    /** What Settings lists the device as — the phone's model, as the app reads it. */
    label: z.string().max(120).optional()
});
export type PushDeviceRegisterRequest = z.infer<typeof pushDeviceRegisterRequestSchema>;

export const pushDeviceSchema = z.object({
    id: idSchema,
    platform: pushPlatformSchema,
    label: z.string(),
    createdAt: z.iso.datetime(),
    lastSeenAt: z.iso.datetime()
});
export type PushDevice = z.infer<typeof pushDeviceSchema>;

/** The account's key, as a device holds it. `secret` is 32 bytes, base64. */
export const pushKeySchema = z.object({
    id: z.string().min(1).max(64),
    secret: z.string().min(1)
});
export type PushKey = z.infer<typeof pushKeySchema>;

export const pushRegistrationSchema = z.object({
    device: pushDeviceSchema,
    key: pushKeySchema,
    /**
     * Whether this instance is configured to send anything at all. A server with no FCM credentials
     * accepts registrations — so a device need not register again once it is configured — and says
     * so here, which is what lets the phone tell somebody why nothing arrives.
     */
    delivering: z.boolean()
});
export type PushRegistration = z.infer<typeof pushRegistrationSchema>;

export const pushDeviceListSchema = z.object({
    devices: z.array(pushDeviceSchema),
    delivering: z.boolean()
});
export type PushDeviceList = z.infer<typeof pushDeviceListSchema>;

/**
 * What a push says once it is opened. The envelope around it — `{ v, k, n, c }`, all strings,
 * because an FCM data message is a map of strings — is described in `packages/server/src/push/`.
 *
 * - `notification`: draw it. `id` is the notification's own, so a re-raise replaces its toast.
 * - `read`: somebody read these somewhere else; take their toasts down. `all` is "read everything".
 * - `cleared`: the centre was emptied; take every toast down.
 */
export const pushMessageSchema = z.discriminatedUnion("type", [
    z.object({
        type: z.literal("notification"),
        id: idSchema,
        title: z.string(),
        body: z.string().optional(),
        kind: z.string(),
        containerId: idSchema.nullable(),
        createdAt: z.iso.datetime(),
        unreadCount: z.number().int().min(0)
    }),
    z.object({
        type: z.literal("read"),
        ids: z.array(idSchema),
        all: z.boolean(),
        unreadCount: z.number().int().min(0)
    }),
    z.object({ type: z.literal("cleared") })
]);
export type PushMessage = z.infer<typeof pushMessageSchema>;
