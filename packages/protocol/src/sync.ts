import { z } from "zod";
import { idSchema } from "./ids.js";
import { containerSchema, permissionLevels } from "./containers.js";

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

/**
 * **Send me the containers I do not have** (ADR 0137).
 *
 * The whole read path for containers, asked once per connection rather than per view. The client
 * says where it stands and the server pushes until it is level; after that the same `containers`
 * frames keep arriving as things change, with nothing further asked for.
 *
 * `since: 0` means "I hold nothing", and the server answers it from the ACL-scoped scan (ADR 0136)
 * rather than from the change feed — the two are different questions and only the server is in a
 * position to know which one this is. Anything else is a watermark and is answered from the feed.
 *
 * Idempotent and re-sendable: a client that reconnects sends it again with whatever watermark it
 * reached, and a client that sends it twice gets the same rows twice, which is a re-application of
 * upserts.
 */
export const syncContainersSinceSchema = z.object({
    channel: z.literal("sync"),
    type: z.literal("containersSince"),
    since: z.number().int().min(0)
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

/**
 * A batch of containers, pushed (ADR 0137).
 *
 * The answer to {@link syncContainersSinceSchema}, and then every later change, in the same shape —
 * which is the point: a client applies one kind of frame and never has to know whether a row arrived
 * because it asked or because somebody else typed. It is the reason
 * {@link containerChangedSchema} exists only as a legacy nudge; a nudge makes the receiver ask,
 * and the whole design here is that it does not have to.
 *
 * **Bounded, and the bound is small on purpose.** Not by the server's 8 MiB `maxPayload` — that is a
 * ceiling, not a target. A frame sits in the socket's send buffer ahead of everything queued behind
 * it, including the CRDT delta of whatever somebody is typing, so the batch size is what decides
 * whether a first copy makes the app feel slow. See `ws/containers.ts` for the arithmetic.
 */
export const syncContainersSchema = z.object({
    channel: z.literal("sync"),
    type: z.literal("containers"),
    /** Whole DTOs, as this reader may see them. A trashed container arrives with `deletedAt` set. */
    rows: z.array(containerSchema),
    /**
     * Containers that no longer exist — ids only, and **not** permission-filtered, because there is
     * no row left to check one against (ADR 0125). Always empty on a first copy: nothing that was
     * destroyed is part of "everything there is".
     */
    removed: z.array(idSchema),
    /** Documents whose content moved, so a peer knows which snapshots to ask for (ADR 0124). */
    documents: z.array(z.object({ containerId: idSchema, kind: z.enum(["content", "tree"]) })),
    /**
     * Where the reader stands once this batch is applied. Kept, and sent back as `since` on the next
     * connection.
     *
     * On a first copy this is the clock as it stood **before** the scan began, repeated on every
     * batch, so that anything which changes during the copy is delivered again by the feed rather
     * than falling in the gap (ADR 0136).
     */
    watermark: z.number().int(),
    /**
     * False while the server is still catching this reader up, true once it is level.
     *
     * A client uses it to know when its copy is usable as a whole rather than in part — the desktop's
     * `listed` claim depends on exactly this, because a level is only known in full when the set is
     * closed. It says nothing about later frames: those keep arriving, each one complete in itself.
     */
    complete: z.boolean()
});

/**
 * Structural changes the sidebar must reflect without polling.
 *
 * **Superseded in practice by {@link syncContainersSchema}** (ADR 0137) and kept because a shell
 * older than the server still listens for it. It says only that *something* about a container
 * changed, so every receiver answered it by asking the server what — three separate reaction sites
 * in the shell, each with its own debouncer, each re-fetching. The push carries the row instead.
 */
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
export type SyncContainersSince = z.infer<typeof syncContainersSinceSchema>;
export type SyncContainers = z.infer<typeof syncContainersSchema>;
