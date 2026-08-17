import type { Blob, BlobSafety, CreateUploadRequest, UploadTicket } from "@note/protocol";
import { and, desc, eq, lt, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { Transform, type Readable } from "node:stream";
import { uuidv7 } from "uuidv7";
import type { Actor } from "../auth/principal.js";
import type { Config } from "../config.js";
import type { AclService } from "../containers/acl.js";
import type { Database, Queryable } from "../db/index.js";
import { blobReferences, blobs, containers, type BlobRow } from "../db/schema.js";
import { AppError, badRequest, notFound } from "../http/errors.js";
import type { Jobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";
import { extractText } from "./extract.js";
import { BlobStorage } from "./storage.js";

/**
 * Blobs (Note.md §3.4, §7.2): content-addressed bytes in object storage, reference-counted by the
 * containers that hold them.
 *
 * Access is always asked *through a container*. A blob has no ACL of its own — deduplication means the
 * same object can belong to a mail attachment and to a file container owned by someone else — so every
 * method takes the container the caller claims to be reading it through, checks that the reference
 * exists, and then goes through the one guard like everything else (CLAUDE.md §4.2).
 *
 * Two invariants hold everything else together:
 *
 * - **Only a `ready` blob is served, deduplicated against or listed.** The digest is the uploader's
 *   claim until the platform has hashed the bytes on their way through; believing it earlier would
 *   let one account decide what another account's file contains (ADR 0005, ADR 0007).
 * - **`refcount` counts the containers referencing bytes that exist.** A `blob_reference` row is
 *   written the moment an upload is requested, so the role survives until the bytes arrive, but it
 *   only starts counting when the blob turns `ready` — which is exactly what makes an upload that was
 *   abandoned halfway look like an orphan to the collector, with no second rule to say so.
 */
export class BlobService {
    constructor(
        private readonly db: Database,
        private readonly storage: BlobStorage,
        private readonly acl: AclService,
        private readonly jobs: Jobs,
        private readonly config: Config,
        private readonly log: Logger
    ) {}

    /** Registers the background handlers this service owns (text extraction, orphan collection). */
    start(): void {
        this.jobs.register("extract", ({ blobId }) => this.runExtraction(blobId));
        this.jobs.register("gc", async () => {
            await this.collectOrphans();
        });

        // The repeating sweep is a local interval rather than a BullMQ repeat: scheduling one would
        // mean reaching past the `Jobs` interface into the queue implementation, and the job it
        // produces is keyed, so several instances ticking at once still enqueue one sweep. Unreferenced
        // so it can never be the reason a process — or a test run — refuses to exit.
        setInterval(() => {
            void this.jobs.enqueue("gc", {}, { key: "gc" });
        }, gcSweepIntervalMs).unref();
    }

    /** Step one of an upload: quota and size checks, deduplication, and where to send the bytes. */
    async requestUpload(actor: Actor, request: CreateUploadRequest): Promise<UploadTicket> {
        await this.acl.requireActor(actor, request.containerId, "edit");
        if (request.size > this.config.MAX_UPLOAD_BYTES) {
            throw badRequest(`This file is larger than the ${this.config.MAX_UPLOAD_BYTES} byte upload limit`);
        }

        const existing = await this.byDigest(request.sha256);

        // The instance already has these bytes: record the reference and there is nothing to upload.
        // Not charged against the quota either — the object exists whether or not this container
        // points at it, so the second person to attach the same slide deck stores nothing.
        if (existing?.status === "ready") {
            await this.db.transaction(async (tx) => {
                await this.addReference(tx, existing.id, request.containerId, request.role, true);
            });
            this.log.debug({ blobId: existing.id, containerId: request.containerId }, "deduplicated an upload");
            return { blob: toDto(existing), upload: null };
        }

        await this.assertWithinQuota(actor, request.size);

        const storageKey = BlobStorage.key(request.sha256);
        const row = existing
            ? // A pending row for the same digest: the previous attempt never finished, so its claim
              // is refreshed and its grace period restarts rather than a second row being created.
              await this.refreshPending(existing.id, request)
            : await this.insertPending(actor, request, storageKey);

        // Written now rather than when the bytes land, because the PUT that carries them names only
        // the container and the role would otherwise be lost.
        await this.db.transaction(async (tx) => {
            await this.addReference(tx, row.id, request.containerId, request.role, false);
        });

        // A route on this origin, not a signature on the store's (ADR 0007). Nothing about the bucket
        // — not its address, not its credentials, not a URL good for one object — leaves this process.
        return {
            blob: toDto(row),
            upload: {
                url: `/api/blobs/${row.id}/content`,
                method: "PUT",
                headers: { "content-type": request.contentType }
            }
        };
    }

    /**
     * Step two, and the last one: the bytes arrive here, on this origin, and are written through to
     * the store as they come (ADR 0007).
     *
     * The digest is computed **while streaming**, which is what makes this simpler than the presigned
     * arrangement it replaced rather than merely different: the platform is holding the bytes anyway,
     * so there is no separate read-back pass and no window in which an object exists unverified. If
     * the digest does not match what the ticket claimed, the object is deleted and the pending row
     * goes with it — a client cannot decide what another account's file contains, which was the whole
     * reason verification exists.
     */
    async receiveUpload(actor: Actor, blobId: string, containerId: string, body: Readable): Promise<Blob> {
        await this.acl.requireActor(actor, containerId, "edit");
        const row = await this.row(blobId);

        // Uploading twice is not an error: a client that retried a request whose response it never saw
        // must not be told its upload failed. The bytes are already verified, so they are not read
        // again — the reference is made sure of and the finished row is answered as it stands.
        if (row.status === "ready") {
            body.resume();
            await this.db.transaction(async (tx) => {
                await this.addReference(tx, row.id, containerId, defaultRole, true);
            });
            return toDto((await this.byId(row.id)) ?? row);
        }

        const hash = createHash("sha256");
        const limit = row.size;
        let received = 0;
        const digesting = body.pipe(
            new Transform({
                transform(chunk: Buffer, _encoding, callback) {
                    received += chunk.length;
                    if (received > limit) {
                        // The route cannot enforce a body limit here: a content-type parser that hands
                        // over the raw stream is one Fastify never reads, so its own limit never runs.
                        // This is where the promise made when the ticket was issued is kept, and it is
                        // kept while the bytes are in flight rather than after they have all arrived.
                        callback(new Error(`upload exceeded the ${limit} bytes it declared`));
                        return;
                    }
                    hash.update(chunk);
                    callback(null, chunk);
                }
            })
        );

        try {
            await this.storage.write(row.storageKey, digesting, row.contentType, row.size);
        } catch (error) {
            // A length that does not match the ticket lands here, as does a store that refused the
            // write. Either way nothing usable exists, and the pending row is left for the collector.
            this.log.warn({ err: error, blobId, received, expected: row.size }, "an upload could not be stored");
            throw badRequest("The upload could not be stored");
        }

        const actual = hash.digest("hex");
        if (actual !== row.sha256) {
            // The bytes are not what was promised, so nothing that referenced this digest may keep
            // pointing at them: the object goes, and the pending row goes with its references. That a
            // second uploader of the same file has to start over is the right trade — the alternative
            // is serving them somebody else's content under their own file's address.
            await this.storage.delete(row.storageKey).catch((error: unknown) => {
                this.log.warn({ err: error, blobId }, "could not delete the object of a mismatched upload");
            });
            await this.db.delete(blobs).where(and(eq(blobs.id, blobId), eq(blobs.status, "pending")));
            this.log.warn({ blobId, claimed: row.sha256, actual }, "rejected an upload whose digest did not match");
            throw badRequest("The uploaded bytes do not match the digest that was claimed");
        }

        const verified = await this.db.transaction(async (tx) => {
            await this.addReference(tx, blobId, containerId, defaultRole, false);
            const [updated] = await tx
                .update(blobs)
                .set({
                    status: "ready",
                    // The count of what the platform actually received, rather than what it was told
                    // to expect. They agree — the store enforces the length — but the row should
                    // record the measurement, not the promise.
                    size: received,
                    refcount: referenceCount(blobId),
                    updatedAt: new Date()
                })
                .where(eq(blobs.id, blobId))
                .returning();
            return updated!;
        });

        await this.jobs.enqueue("extract", { blobId }, { key: blobId });
        this.log.info({ blobId, size: received, containerId }, "stored and verified an upload");
        return toDto(verified);
    }

    async get(actor: Actor, blobId: string, containerId: string): Promise<Blob> {
        return toDto(await this.reachable(actor, blobId, containerId, "view"));
    }

    /**
     * The container these bytes are an **export of**, when they are one and the caller may see it.
     *
     * This exists because of the round trip (§7.7, ADR 0025). A diagram put into a chat message leaves
     * as a picture, and the copy that comes back through the mirror is a file: the same bytes, so —
     * blobs being content-addressed — *the same blob*, now referenced a second time by the attachment.
     * The `export` reference written when the render finished is therefore still on it, and it is the
     * one durable statement of where that picture came from. A reader that asks can draw the diagram
     * itself rather than a flat copy of it, with nothing embedded in the message text to say so and no
     * link to this instance travelling to a recipient who has never heard of it.
     *
     * Two permission checks, not one. The first is the ordinary "may you read this blob through the
     * container you are holding"; the second is about the *source*, and it is the whole point — a
     * picture of somebody's private diagram may be readable by everyone in the room, and that says
     * nothing about who may read the diagram. Somebody who may not gets `null` and sees the picture,
     * which is exactly what was sent.
     */
    async exportedFrom(actor: Actor, blobId: string, containerId: string): Promise<{ containerId: string } | null> {
        await this.reachable(actor, blobId, containerId, "view");
        const rows = await this.db
            .select({ containerId: blobReferences.containerId })
            .from(blobReferences)
            .where(and(eq(blobReferences.blobId, blobId), eq(blobReferences.role, "export")));

        for (const row of rows) {
            // The same guard as everywhere else (CLAUDE.md §4.2), with its refusal read as an answer
            // rather than an error: a blob the caller cannot trace is not a failure, it is an ordinary
            // picture. The loop is for the improbable case of one file being the export of two
            // containers — identical bytes — where the answer is whichever one they may look at.
            try {
                await this.acl.requireActor(actor, row.containerId, "view");
                return { containerId: row.containerId };
            } catch {
                continue;
            }
        }
        return null;
    }

    /** Everything a container references, for a viewer that was given the container and not the blob. */
    async listForContainer(actor: Actor, containerId: string): Promise<Blob[]> {
        await this.acl.requireActor(actor, containerId, "view");
        const rows = await this.db
            .select({ blob: blobs })
            .from(blobReferences)
            .innerJoin(blobs, eq(blobs.id, blobReferences.blobId))
            .where(and(eq(blobReferences.containerId, containerId), eq(blobs.status, "ready")))
            .orderBy(desc(blobs.createdAt));
        return rows.map((row) => toDto(row.blob));
    }

    /**
     * The bytes, as a stream this process reads from the store and writes to the response.
     *
     * Everything the response says about the content is decided here, from the row and from the
     * container the caller asked through — never read back from whatever the store happens to have
     * recorded. `range` is passed through so a media element can seek without this route learning how.
     */
    async openContent(
        actor: Actor,
        blobId: string,
        containerId: string,
        options: { download: boolean; range?: string }
    ): Promise<{
        body: Readable;
        contentType: string;
        disposition: string;
        status: 200 | 206;
        contentLength?: number;
        contentRange?: string;
    }> {
        const row = await this.reachable(actor, blobId, containerId, "view");
        if (row.status !== "ready") {
            // Unverified bytes are not served at all, to anyone, for any reason.
            throw notFound("No such blob");
        }

        // The name the file is saved under comes from the container the caller asked through, so the
        // same object downloaded from two containers arrives with each one's name. `safety` is not
        // consulted: §7.2 governs whether a client *previews* a file unasked, not whether a person who
        // has asked for it may have it.
        const [container] = await this.db
            .select({ title: containers.title })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        const filename = container?.title.trim() ? container.title.trim() : row.id;

        const object = await this.storage.read(row.storageKey, options.range);
        return {
            body: object.body,
            contentType: row.contentType,
            disposition: contentDisposition(filename, options.download),
            status: object.contentRange ? 206 : 200,
            ...(object.contentLength !== undefined && { contentLength: object.contentLength }),
            ...(object.contentRange !== undefined && { contentRange: object.contentRange })
        };
    }

    /** The `safe`/`unsafe` override (§7.2). */
    async setSafety(actor: Actor, blobId: string, containerId: string, safety: BlobSafety): Promise<Blob> {
        await this.reachable(actor, blobId, containerId, "edit");
        // The flag travels with the bytes rather than with the reference: clearing it means "I have
        // looked at this file", and that is a statement about the file, not about one of its homes.
        const [updated] = await this.db
            .update(blobs)
            .set({ safety, updatedAt: new Date() })
            .where(eq(blobs.id, blobId))
            .returning();
        return toDto(updated!);
    }

    /**
     * Stores bytes the platform itself produced — a render's output — and references them from a
     * container. No presigning, because there is no browser in this path.
     */
    async store(
        bytes: Uint8Array,
        contentType: string,
        options: { containerId: string; role: string; uploadedBy?: string | null; safety?: BlobSafety }
    ): Promise<Blob> {
        // No ACL check here on purpose: this is the platform storing its own output on behalf of a
        // request whose permission was answered when the work was queued. Everything a *caller* can
        // reach goes through the guarded methods above.
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const storageKey = BlobStorage.key(sha256);
        const existing = await this.byDigest(sha256);

        if (existing?.status !== "ready") {
            await this.storage.put(storageKey, bytes, contentType);
        }

        const stored = await this.db.transaction(async (tx) => {
            const [row] = await tx
                .insert(blobs)
                .values({
                    id: existing?.id ?? uuidv7(),
                    sha256,
                    size: bytes.byteLength,
                    contentType,
                    storageKey,
                    status: "ready",
                    safety: options.safety ?? "safe",
                    uploadedBy: options.uploadedBy ?? null
                })
                .onConflictDoUpdate({
                    target: blobs.sha256,
                    set: { status: "ready", size: bytes.byteLength, contentType, updatedAt: new Date() }
                })
                .returning();
            await this.addReference(tx, row!.id, options.containerId, options.role, false);
            const [counted] = await tx
                .update(blobs)
                .set({ refcount: referenceCount(row!.id) })
                .where(eq(blobs.id, row!.id))
                .returning();
            return counted!;
        });

        if (stored.extractionStatus === "pending") {
            await this.jobs.enqueue("extract", { blobId: stored.id }, { key: stored.id });
        }
        return toDto(stored);
    }

    /** Drops a container's reference to a blob, decrementing the count the collector reads. */
    async dereference(blobId: string, containerId: string, role?: string): Promise<void> {
        await this.db.transaction(async (tx) => {
            const conditions = [eq(blobReferences.blobId, blobId), eq(blobReferences.containerId, containerId)];
            if (role !== undefined) {
                conditions.push(eq(blobReferences.role, role));
            }
            const removed = await tx
                .delete(blobReferences)
                .where(and(...conditions))
                .returning({ id: blobReferences.id });
            if (removed.length === 0) {
                return;
            }
            // Clamped, because a pending blob's references are deliberately uncounted (see the class
            // comment) and dropping one of those must not take the count negative.
            await tx
                .update(blobs)
                .set({
                    refcount: sql`greatest(${blobs.refcount} - ${removed.length}, 0)`,
                    updatedAt: new Date()
                })
                .where(eq(blobs.id, blobId));
        });
    }

    /** Deletes objects nothing has referenced for longer than the grace period. Returns how many. */
    async collectOrphans(): Promise<number> {
        // `updatedAt` rather than `createdAt`: the clock starts when a blob *became* unreferenced, so a
        // file attached for a year and then detached still gets its full grace period, and so does an
        // upload that was requested and abandoned.
        const cutoff = new Date(Date.now() - this.config.BLOB_GC_GRACE_SECONDS * 1000);
        const candidates = await this.db
            .select({ id: blobs.id, storageKey: blobs.storageKey })
            .from(blobs)
            .where(and(eq(blobs.refcount, 0), lt(blobs.updatedAt, cutoff)))
            .limit(gcBatchSize);

        let collected = 0;
        for (const candidate of candidates) {
            // The object first: a row that outlives its object is a blob that 404s and gets swept next
            // time round, whereas an object that outlives its row is billed forever with nothing left
            // in the database that knows its key.
            try {
                await this.storage.delete(candidate.storageKey);
            } catch (error) {
                this.log.warn({ err: error, blobId: candidate.id }, "could not delete an orphaned object");
                continue;
            }

            // Re-checked in the delete itself, so a blob that was referenced between the scan and here
            // keeps its row. Its bytes are gone, which is why the grace period is a day and not a
            // minute — but a dangling row is recoverable and a dangling reference is not.
            const removed = await this.db
                .delete(blobs)
                .where(and(eq(blobs.id, candidate.id), eq(blobs.refcount, 0), lt(blobs.updatedAt, cutoff)))
                .returning({ id: blobs.id });
            if (removed.length === 0) {
                this.log.error({ blobId: candidate.id }, "an orphan was referenced while it was being collected");
                continue;
            }
            collected += 1;
        }

        if (collected > 0) {
            this.log.info({ collected }, "collected orphaned blobs");
        }
        return collected;
    }

    /** The §5 text projection of a blob's bytes, for the search index. Empty until extraction runs. */
    async text(blobId: string): Promise<string> {
        const row = await this.byId(blobId);
        return row?.extractedText ?? "";
    }

    // --- internals ---------------------------------------------------------------------------------

    /**
     * The guard for everything a caller may name a blob in. Two questions, in this order: may the
     * actor read the container they named, and does that container actually hold this blob. Both
     * failures answer 404 — a blob id must not be probeable from a container that does not reference
     * it, any more than a container id is probeable by someone with no grant on it.
     */
    private async reachable(
        actor: Actor,
        blobId: string,
        containerId: string,
        level: "view" | "edit"
    ): Promise<BlobRow> {
        await this.acl.requireActor(actor, containerId, level);
        const [row] = await this.db
            .select({ blob: blobs })
            .from(blobs)
            .innerJoin(blobReferences, eq(blobReferences.blobId, blobs.id))
            .where(and(eq(blobs.id, blobId), eq(blobReferences.containerId, containerId)))
            .limit(1);
        if (!row) {
            throw notFound("No such blob");
        }
        return row.blob;
    }

    private async byId(blobId: string): Promise<BlobRow | undefined> {
        const [row] = await this.db.select().from(blobs).where(eq(blobs.id, blobId)).limit(1);
        return row;
    }

    private async row(blobId: string): Promise<BlobRow> {
        const row = await this.byId(blobId);
        if (!row) {
            throw notFound("No such blob");
        }
        return row;
    }

    private async byDigest(sha256: string): Promise<BlobRow | undefined> {
        const [row] = await this.db.select().from(blobs).where(eq(blobs.sha256, sha256)).limit(1);
        return row;
    }

    private async insertPending(actor: Actor, request: CreateUploadRequest, storageKey: string): Promise<BlobRow> {
        const [row] = await this.db
            .insert(blobs)
            .values({
                id: uuidv7(),
                sha256: request.sha256,
                size: request.size,
                contentType: request.contentType,
                storageKey,
                status: "pending",
                safety: request.safety,
                // A plugin service is not a person and `uploaded_by` is a user id; the container it
                // attached the bytes to is what records where they came from.
                uploadedBy: typeof actor === "string" ? actor : null
            })
            // Two people uploading the same new file at the same moment: one insert wins, both get a
            // ticket for the same object, and whichever completes first verifies it for both.
            .onConflictDoNothing({ target: blobs.sha256 })
            .returning();
        return row ?? (await this.row((await this.byDigest(request.sha256))!.id));
    }

    private async refreshPending(blobId: string, request: CreateUploadRequest): Promise<BlobRow> {
        const [row] = await this.db
            .update(blobs)
            .set({
                size: request.size,
                contentType: request.contentType,
                safety: request.safety,
                updatedAt: new Date()
            })
            .where(and(eq(blobs.id, blobId), eq(blobs.status, "pending")))
            .returning();
        return row ?? (await this.row(blobId));
    }

    /**
     * Inserts the reference if the container does not already hold this blob in this role, and — when
     * the bytes are verified — makes the refcount say so. Returns whether anything was added.
     */
    private async addReference(
        tx: Queryable,
        blobId: string,
        containerId: string,
        role: string,
        counts: boolean
    ): Promise<boolean> {
        const inserted = await tx
            .insert(blobReferences)
            .values({ id: uuidv7(), blobId, containerId, role })
            .onConflictDoNothing()
            .returning({ id: blobReferences.id });
        if (inserted.length === 0) {
            return false;
        }
        if (counts) {
            await tx
                .update(blobs)
                .set({ refcount: sql`${blobs.refcount} + 1`, updatedAt: new Date() })
                .where(eq(blobs.id, blobId));
            // A container that has just been given bytes has new indexable text, and on the
            // deduplicated path that is the *only* signal there will be: the extraction already ran,
            // for somebody else's container, and its "reindex everyone referencing this blob" pass is
            // long over. Without this, uploading a file the instance already has produces a container
            // nobody can find — which is precisely the case a search test is least likely to cover,
            // because the first upload of a fixture always works.
            await this.jobs.enqueue("index", { containerId }, { key: containerId, delay: indexDelay });
        }
        return true;
    }

    /**
     * The per-user storage budget (`USER_QUOTA_BYTES`, off by default). Counted over the bytes an
     * account has actually caused to be stored — ready blobs it uploaded that something still
     * references — so deduplicating onto an existing object costs nobody anything, and a file whose
     * last reference went away stops being charged before the collector gets to it.
     *
     * Answered 413 rather than 400: the request is well-formed and would be accepted from an account
     * with room, which is precisely what "payload too large" means and what a client needs to tell
     * apart from "this file is malformed".
     */
    private async assertWithinQuota(actor: Actor, size: number): Promise<void> {
        if (this.config.USER_QUOTA_BYTES <= 0 || typeof actor !== "string") {
            return;
        }
        const [row] = await this.db
            .select({ used: sql<string>`coalesce(sum(${blobs.size}), 0)` })
            .from(blobs)
            .where(and(eq(blobs.uploadedBy, actor), eq(blobs.status, "ready"), sql`${blobs.refcount} > 0`));

        const used = Number(row?.used ?? 0);
        if (used + size > this.config.USER_QUOTA_BYTES) {
            throw new AppError("payload_too_large", "This upload would exceed your storage quota", {
                context: { used, size, quota: this.config.USER_QUOTA_BYTES }
            });
        }
    }

    /**
     * The whole object in memory, for an extractor that needs random access to it. Assembled into a
     * plain `Uint8Array` rather than a `Buffer`: pdfjs refuses a Buffer outright, because a Node view
     * over a pooled allocation is exactly the shape that has historically been transferred to a worker
     * and taken the rest of the pool with it.
     */
    private async readAll(storageKey: string): Promise<Uint8Array> {
        const chunks: Uint8Array[] = [];
        let total = 0;
        const { body } = await this.storage.read(storageKey);
        for await (const chunk of body as AsyncIterable<Uint8Array>) {
            chunks.push(chunk);
            total += chunk.byteLength;
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return bytes;
    }

    /**
     * The `extract` job. Nothing in here throws: a PDF the platform cannot parse is a search result
     * that is a little poorer, not work to retry three times with backoff, and the status column is
     * where that outcome belongs.
     */
    private async runExtraction(blobId: string): Promise<void> {
        try {
            const row = await this.byId(blobId);
            if (!row || row.status !== "ready" || row.extractionStatus !== "pending") {
                return;
            }
            if (row.size > this.config.EXTRACT_MAX_BYTES) {
                this.log.debug({ blobId, size: row.size }, "blob too large to extract text from");
                await this.finishExtraction(blobId, "unsupported", null);
                await this.reindexReferencing(blobId);
                return;
            }

            const bytes = await this.readAll(row.storageKey);
            const result = await extractText(bytes, row.contentType, {
                ocrCommand: this.config.OCR_COMMAND,
                log: this.log
            });
            await this.finishExtraction(blobId, result.status, result.text);
            await this.reindexReferencing(blobId);
        } catch (error) {
            this.log.error({ err: error, blobId }, "text extraction failed");
            await this.finishExtraction(blobId, "failed", null).catch((failure: unknown) => {
                this.log.error({ err: failure, blobId }, "could not record a failed extraction");
            });
        }
    }

    /**
     * Reindexes every container holding these bytes, whatever the extraction concluded.
     *
     * Not only on success, which is the mistake that is easy to make here: the text lives on the blob
     * but is *found* through the containers referencing it, and a container whose file turned out to
     * be a PNG with no OCR configured still has to be findable by its name. Indexing only the ones
     * that produced text would leave every unsupported file invisible to search.
     *
     * Keyed and delayed like every other index job, so ten attachments landing at once still cost one
     * pass per container.
     */
    private async reindexReferencing(blobId: string): Promise<void> {
        const referencing = await this.db
            .selectDistinct({ containerId: blobReferences.containerId })
            .from(blobReferences)
            .where(eq(blobReferences.blobId, blobId));
        for (const { containerId } of referencing) {
            await this.jobs.enqueue("index", { containerId }, { key: containerId, delay: indexDelay });
        }
    }

    private async finishExtraction(
        blobId: string,
        status: "ready" | "unsupported" | "failed",
        text: string | null
    ): Promise<void> {
        await this.db
            .update(blobs)
            .set({ extractionStatus: status, extractedText: text, updatedAt: new Date() })
            .where(eq(blobs.id, blobId));
    }
}

/**
 * RFC 6266, with an ASCII fallback so a non-ASCII file name survives a client that ignores the
 * extended form. Written here rather than taken from a dependency because it is six lines and the
 * header is one this service is the only producer of.
 */
function contentDisposition(filename: string, download: boolean): string {
    const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    return (
        `${download ? "attachment" : "inline"}; filename="${ascii}"; ` +
        `filename*=UTF-8''${encodeURIComponent(filename)}`
    );
}

/** The role a reference gets when nobody said otherwise — a file container's own bytes. */
const defaultRole = "content";

/**
 * How long an `index` job waits before it runs. The delay is the debounce (ADR 0006), and it matches
 * `SearchService`'s own so that a container being written to and given a file at the same moment is
 * still indexed once.
 */
const indexDelay = 500;

/** How often the repeating sweep is enqueued. Hourly: the grace period is measured in days. */
const gcSweepIntervalMs = 60 * 60 * 1000;

/** How many orphans one sweep deletes. The next sweep takes the rest; nothing here is urgent. */
const gcBatchSize = 500;

/**
 * The refcount recomputed from the reference rows. Used only where a blob's status changes, never in
 * the collector's scan — that is the whole reason the column exists (ADR 0005).
 */
function referenceCount(blobId: string) {
    return sql<number>`(select count(*)::int from ${blobReferences} where ${blobReferences.blobId} = ${blobId})`;
}

export function toDto(row: BlobRow): Blob {
    return {
        id: row.id,
        sha256: row.sha256,
        size: row.size,
        contentType: row.contentType,
        status: row.status,
        safety: row.safety,
        extractionStatus: row.extractionStatus,
        createdAt: row.createdAt.toISOString()
    };
}
