import { z } from "zod";
import { containerReferenceSchema } from "./containers.js";
import { idSchema } from "./ids.js";
import { blobSchema } from "./blobs.js";
import { containerSchema, permissionLevels } from "./containers.js";

/**
 * The `sync` and `presence` channels.
 *
 * CRDT updates are bytes, and base64 would add a third to every keystroke's worth of traffic, so they
 * travel as **binary frames** (see `frames.ts`) with a small JSON header. Everything that is not a
 * payload — subscribe, unsubscribe, acknowledgements, presence — stays a plain JSON frame, because
 * being able to read the control plane in a network tab is worth more than the bytes it costs.
 */

/**
 * Which of a container's documents a `sync` frame is about (ADR 0003).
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
 * **Send me the containers I do not have** (ADR 0103).
 *
 * The whole read path for containers, asked once per connection rather than per view. The client
 * says where it stands and the server pushes until it is level; after that the same `containers`
 * frames keep arriving as things change, with nothing further asked for.
 *
 * `since: 0` means "I hold nothing", and the server answers it from the ACL-scoped scan (ADR 0103)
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
    since: z.number().int().min(0),
    /**
     * **And the files, please** (ADR 0103).
     *
     * Asked for by the peer that keeps an offline copy and by nothing else. A browser tab wants a
     * container's bytes when it draws one and not a moment before — it has a server, and an `<img>`
     * pointed at `/api/blobs/:id/content` is already the right way to get them. A machine that has to
     * work with no server at all needs them **before** anybody looks, because the moment somebody
     * looks is the moment there is nothing to ask.
     *
     * Optional, and absent means no: a client that has never heard of this asks for what it always
     * asked for, and the server sends what it always sent.
     */
    blobs: z.boolean().optional()
});

/**
 * The largest presence state a client may send, serialised.
 *
 * Sized from what is sent: a caret is a few hundred characters, and the largest state is a drawing's
 * — an unfinished stroke the plugin caps at 32 KiB (`excalidraw/src/lib/presence.ts`), a pointer and
 * the selected element ids. 64 KiB holds those with a selection of about a thousand elements; a state
 * past it is dropped by the server, so that peer's presence stops moving until it is small again.
 */
export const PRESENCE_STATE_CHARS = 64 * 1024;

export const presenceUpdateSchema = z.object({
    channel: z.literal("presence"),
    type: z.literal("awareness"),
    containerId: idSchema,
    /**
     * Opaque to the platform — cursor, selection, viewport, whatever the container type uses. It is
     * never persisted and never inspected; it is relayed to the other subscribers as-is.
     *
     * At most {@link PRESENCE_STATE_CHARS} serialised (security review 2026-12-14, M7): it is relayed
     * to every co-reader and kept for each newcomer, and an 8 MiB state cost 8 KiB to send.
     */
    state: z
        .record(z.string(), z.unknown())
        .refine((state) => JSON.stringify(state).length <= PRESENCE_STATE_CHARS, "Presence state is too large")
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
 * A batch of containers, pushed (ADR 0103).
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
     * no row left to check one against (ADR 0103). Always empty on a first copy: nothing that was
     * destroyed is part of "everything there is".
     */
    removed: z.array(idSchema),
    /**
     * Containers this reader **may no longer hold**, because a move or a withdrawn share took them out
     * of what it can read. Ids only, for the same reason as `removed`: there is no row this reader may
     * be sent. Unlike `removed` the container still exists, and something beneath it may still be
     * readable through another grant, so a receiver forgets the id and what it holds beneath it and
     * then asks for those descendants again through the ACL, keeping what comes back.
     *
     * Optional so that an app built before it parses the frame unchanged, and absent when empty.
     */
    unreadable: z.array(idSchema).optional(),
    /** Documents whose content moved, so a peer knows which snapshots to ask for (ADR 0103). */
    documents: z.array(z.object({ containerId: idSchema, kind: z.enum(["content", "tree"]) })),
    /**
     * Which of these containers embed which others — **always empty** since ADR 0135
     * took away the only reader. Kept on the wire because installed desktop apps parse frames with a
     * schema that requires it.
     */
    references: z.array(containerReferenceSchema),
    /**
     * Where the reader stands once this batch is applied. Kept, and sent back as `since` on the next
     * connection.
     *
     * On a first copy this is the clock as it stood **before** the scan began, repeated on every
     * batch, so that anything which changes during the copy is delivered again by the feed rather
     * than falling in the gap (ADR 0103).
     */
    watermark: z.number().int(),
    /**
     * **How many containers this reader can read**, in total — the denominator for a first copy.
     *
     * Sent while the push is still catching a reader up, which is the only time anything is waiting
     * on it. Absent once `complete` has been true: a later frame is somebody else's edit arriving,
     * and there is nothing to be a fraction of.
     *
     * The same number `firstCopySchema.total` carries, from the same place, because the two paths
     * fill the same copy and a person watching should not be able to tell which one is running.
     */
    total: z.number().int().nonnegative().optional(),
    /**
     * False while the server is still catching this reader up, true once it is level.
     *
     * A client uses it to know when its copy is usable as a whole rather than in part — the desktop's
     * `listed` claim depends on exactly this, because a level is only known in full when the set is
     * closed. It says nothing about later frames: those keep arriving, each one complete in itself.
     */
    complete: z.boolean(),
    /**
     * **Somebody's change arriving live**, not a page of this reader's own catch-up.
     *
     * A live frame is sent to every connected reader the moment a container changes, whatever that
     * reader has asked for, so its `watermark` and `complete` describe no position in this reader's
     * copy. A receiver applies its rows and ids and must not take its watermark as where it stands, nor
     * its `complete` as the end of a catch-up. Optional, and absent on every frame that answers
     * `containersSince`.
     */
    live: z.literal(true).optional()
});

/**
 * **Which files these containers hold** (ADR 0103).
 *
 * Sent only to a peer that asked for them in {@link syncContainersSinceSchema}, and sent as the rows
 * go out — the same batches, one frame behind — so a copy learns what a container references at the
 * moment it learns the container exists.
 *
 * It is a *listing*, not the bytes. The receiver already holds most of what it will be told about,
 * and the server has no way of knowing which: a blob is content-addressed and shared between
 * containers, so the same object is listed under every one that references it. So the listing is
 * pushed and the bytes are asked for, one round trip that turns a whole workspace of files into only
 * the ones this machine has not got.
 *
 * Under the same shape `GET /api/containers/:id/blobs` answers with, because the receiver stores it
 * under that URL: the copy is keyed by the address a client would have asked at, and a listing
 * written under any other key is a row nothing will ever read.
 */
export const syncBlobsSchema = z.object({
    channel: z.literal("sync"),
    type: z.literal("blobs"),
    items: z.array(
        z.object({
            containerId: idSchema,
            /** Every verified, ready blob this container references — the whole listing, or nothing. */
            blobs: z.array(blobSchema)
        })
    )
});

/**
 * **Send me these bytes** (ADR 0103).
 *
 * The other half of {@link syncBlobsSchema}, and the reason the push does not simply send everything:
 * what a copy is missing is a fact only the copy has. Bounded by the client — it asks for a few at a
 * time and asks again as they arrive — so that a workspace of ten thousand files is a queue rather
 * than a demand.
 *
 * Every pair is checked against the ACL on the way out, exactly as `GET /api/blobs/:id/content` is:
 * a blob is reached **through** a container, and a pair naming one the reader cannot see is answered
 * the way that route answers, which is not at all.
 */
export const syncBlobFetchSchema = z.object({
    channel: z.literal("sync"),
    type: z.literal("blobFetch"),
    items: z.array(z.object({ blobId: idSchema, containerId: idSchema })).max(64),
    /**
     * Stored encodings the asker can keep as they are — so a file the server has already compressed
     * is sent compressed rather than decompressed here and compressed again there (ADR 0005). Optional
     * in both directions: an older core never sends it and is sent plain bytes, and an older server
     * strips it and sends plain bytes, which the asker then compresses itself.
     */
    encodings: z
        .array(z.enum(["zstd"]))
        .max(4)
        .optional()
});

/**
 * These bytes are not coming.
 *
 * The blob is gone, or was never readable through that container, or the store could not open it.
 * Said out loud rather than left silent because the asker has a queue: a request that is answered
 * with nothing at all is one slot of that queue held for ever, and a copy that stops making progress
 * with no error anywhere is the shape of bug this whole design exists to avoid.
 */
export const syncBlobMissingSchema = z.object({
    channel: z.literal("sync"),
    type: z.literal("blobMissing"),
    blobId: idSchema,
    containerId: idSchema
});

/**
 * Structural changes the sidebar must reflect without polling.
 *
 * **Superseded in practice by {@link syncContainersSchema}** (ADR 0103) and kept because a shell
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
export type SyncBlobs = z.infer<typeof syncBlobsSchema>;
export type SyncBlobFetch = z.infer<typeof syncBlobFetchSchema>;
export type SyncBlobMissing = z.infer<typeof syncBlobMissingSchema>;
