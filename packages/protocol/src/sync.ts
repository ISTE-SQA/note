import { z } from "zod";
import { idSchema } from "./ids.js";
import { permissionLevels } from "./containers.js";

/**
 * The `sync` and `presence` channels (Note.md §4).
 *
 * CRDT updates are bytes, and base64 would add a third to every keystroke's worth of traffic, so they
 * travel as **binary frames** (see `frames.ts`) with a small JSON header. Everything that is not a
 * payload — subscribe, unsubscribe, acknowledgements, presence — stays a plain JSON frame, because
 * being able to read the control plane in a network tab is worth more than the bytes it costs.
 */

/**
 * Which of a container's documents a `sync` frame is about (ADR 0040).
 *
 * `content` is the container's own document — the text, the cells, the drawing — and is what every
 * frame meant before there was a second kind. `tree` is the containment structure governed by an ACL
 * root: its id is that root's container id, and everything in it is a container the same grants
 * govern. Defaulted rather than required so that a frame written before this existed still parses as
 * what it meant.
 */
export const docKindSchema = z.enum(["content", "tree"]).default("content");
export type DocKind = "content" | "tree";

// --- client → server ---------------------------------------------------------------------------------

export const syncSubscribeSchema = z.object({
    channel: z.literal("sync"),
    type: z.literal("subscribe"),
    containerId: idSchema,
    kind: docKindSchema,
    /**
     * The client's Loro version vector, base64. On reconnect this makes the server send only the
     * delta instead of a fresh snapshot. Absent means "send me everything".
     */
    version: z.string().optional()
});

export const syncUnsubscribeSchema = z.object({
    channel: z.literal("sync"),
    type: z.literal("unsubscribe"),
    containerId: idSchema,
    kind: docKindSchema
});

export const presenceUpdateSchema = z.object({
    channel: z.literal("presence"),
    type: z.literal("awareness"),
    containerId: idSchema,
    /**
     * Opaque to the platform — cursor, selection, viewport, whatever the container type uses. It is
     * never persisted and never inspected; it is relayed to the other subscribers as-is.
     */
    state: z.record(z.string(), z.unknown())
});

// --- server → client ---------------------------------------------------------------------------------

export const syncSubscribedSchema = z.object({
    channel: z.literal("sync"),
    type: z.literal("subscribed"),
    containerId: idSchema,
    kind: docKindSchema,
    permission: z.enum(permissionLevels),
    /** Server's version vector after the initial payload, base64. */
    version: z.string()
});

export const syncUnsubscribedSchema = z.object({
    channel: z.literal("sync"),
    type: z.literal("unsubscribed"),
    containerId: idSchema,
    kind: docKindSchema,
    /** Set when the server ended the subscription (permission revoked, container deleted). */
    reason: z.enum(["client", "forbidden", "deleted"]).optional()
});

export const syncErrorSchema = z.object({
    channel: z.literal("sync"),
    // Not plain "error": the whole envelope union discriminates on `type`, and the `system` channel
    // already owns that name.
    type: z.literal("syncError"),
    containerId: idSchema,
    kind: docKindSchema,
    code: z.enum(["forbidden", "not_found", "rejected", "internal"]),
    message: z.string()
});

export const presenceStateSchema = z.object({
    channel: z.literal("presence"),
    type: z.literal("state"),
    containerId: idSchema,
    clientId: z.string(),
    userId: idSchema,
    displayName: z.string(),
    state: z.record(z.string(), z.unknown())
});

export const presenceLeftSchema = z.object({
    channel: z.literal("presence"),
    type: z.literal("left"),
    containerId: idSchema,
    clientId: z.string()
});

/** Structural changes the sidebar must reflect without polling. */
export const containerChangedSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("containerChanged"),
    containerId: idSchema,
    parentId: idSchema.nullable(),
    change: z.enum(["created", "updated", "moved", "deleted", "restored", "aclChanged"])
});

export type SyncSubscribe = z.infer<typeof syncSubscribeSchema>;
export type SyncUnsubscribe = z.infer<typeof syncUnsubscribeSchema>;
export type PresenceUpdate = z.infer<typeof presenceUpdateSchema>;
export type SyncSubscribed = z.infer<typeof syncSubscribedSchema>;
export type PresenceState = z.infer<typeof presenceStateSchema>;
export type PresenceLeft = z.infer<typeof presenceLeftSchema>;
/**
 * Either half of the presence channel, which is what a relay and a retained snapshot both deal in
 * (ADR 0075).
 */
export type PresenceFrame = PresenceState | PresenceLeft;
export type ContainerChanged = z.infer<typeof containerChangedSchema>;
