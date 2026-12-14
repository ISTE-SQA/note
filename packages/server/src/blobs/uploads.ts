import type { Blob, CreateUploadRequest, UploadTicket } from "@note/protocol";
import { and, eq, sql } from "drizzle-orm";
import { createHash, type Hash } from "node:crypto";
import { Transform, type Readable } from "node:stream";
import { uuidv7 } from "uuidv7";
import type { Actor } from "../auth/principal.js";
import type { Config } from "../config.js";
import type { AclService } from "../containers/acl.js";
import type { Database, Transaction } from "../db/index.js";
import { blobAliases, blobReferences, blobs, type BlobRow } from "../db/schema.js";
import { AppError, badRequest, conflict, notFound } from "../http/errors.js";
import type { Jobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";
import { indexDelay } from "./extraction.js";
import { referenceCount, toDto, type BlobLedger } from "./ledger.js";
import { BlobStorage } from "./storage.js";
import type { StoredObjects } from "./stored-object.js";

/**
 * The upload path (ADR 0005, ADR 0227): the ticket that says a container asked for some bytes, and
 * the PUT on this origin that redeems it — hashed while it streams, compared against an object the
 * instance already holds, and refused when it is not what the ticket claimed.
 *
 * A module of its own because the two steps share one protocol and its rules — quota, aliases, the
 * unverified claim, the three outcomes of an arriving body — and nothing else in `BlobService` takes
 * part in it.
 */
export class BlobUploads {
    constructor(
        private readonly db: Database,
        private readonly storage: BlobStorage,
        private readonly acl: AclService,
        private readonly jobs: Jobs,
        private readonly config: Config,
        private readonly log: Logger,
        private readonly ledger: BlobLedger,
        private readonly objects: StoredObjects
    ) {}

    /** Step one of an upload: quota and size checks, and where to send the bytes. */
    async requestUpload(actor: Actor, request: CreateUploadRequest): Promise<UploadTicket> {
        await this.acl.requireActor(actor, request.containerId, "edit");
        if (request.size > this.config.MAX_UPLOAD_BYTES) {
            throw badRequest(`This file is larger than the ${this.config.MAX_UPLOAD_BYTES} byte upload limit`);
        }

        // A name the caller has already handed out (ADR 0227). It may be this very upload asked again
        // — a queue replaying a ticket whose answer it never saw — which is the ordinary retry, and it
        // may name bytes this instance already holds under another id, which becomes an alias below.
        // What it may never do is name *different* bytes: that would be one account deciding what
        // another account's id points at.
        const named =
            request.id === undefined ? undefined : await this.ledger.byId(await this.ledger.canonical(request.id));
        if (named && named.sha256 !== request.sha256) {
            throw conflict("That blob id already names other bytes");
        }

        const existing = named ?? (await this.ledger.byDigest(request.sha256));

        // The instance may already hold these bytes, and this is still a ticket rather than an answer.
        // Deduplication happens in `receiveUpload`, against the bytes themselves: a digest is a claim
        // about a file, and a claim is not possession of one. What is skipped here is the *quota* —
        // the object exists whether or not this container comes to point at it, so the second person
        // to attach the same slide deck is not charged for storing it a second time.
        const deduplicating = existing?.status === "ready";
        if (!deduplicating) {
            await this.assertWithinQuota(actor, request.size);
        }

        const storageKey = BlobStorage.key(request.sha256);
        const row = deduplicating
            ? existing!
            : existing
              ? // A pending row for the same digest: the previous attempt never finished, so its claim
                // is refreshed and its grace period restarts rather than a second row being created.
                await this.refreshPending(existing.id, request)
              : await this.insertPending(actor, request, storageKey);

        // The claim this ticket makes: which container asked, in which role. It is written now because
        // the PUT that carries the bytes names only the container and the role would otherwise be
        // lost — and because `receiveUpload` refuses bytes for a blob no ticket was issued for, which
        // is what stops one account's upload from being hijacked or destroyed by another (F1).
        //
        // Uncounted, always. A reference only starts counting once the bytes behind it are verified,
        // so a claim on a `ready` blob confers nothing until the uploader has proved they hold it.
        await this.db.transaction(async (tx) => {
            await this.ledger.addReference(tx, row.id, request.containerId, request.role, false);
            if (request.id !== undefined && request.id !== row.id) {
                await tx.insert(blobAliases).values({ id: request.id, blobId: row.id }).onConflictDoNothing();
            }
        });

        // A route on this origin, not a signature on the store's (ADR 0005). Nothing about the bucket
        // — not its address, not its credentials, not a URL good for one object — leaves this process.
        //
        // Under the name the caller asked by, when it asked by one: the PUT resolves it like every
        // other route, and a client that compares the two can tell an instance that honoured its name
        // from one too old to know the field (ADR 0227).
        return {
            blob: toDto(row),
            upload: {
                url: `/api/blobs/${request.id ?? row.id}/content`,
                method: "PUT",
                headers: { "content-type": request.contentType }
            }
        };
    }

    /**
     * Step two, and the last one: the bytes arrive here, on this origin, and are written through to
     * the store as they come (ADR 0005).
     *
     * The digest is computed **while streaming**, which is what makes this simpler than the presigned
     * arrangement it replaced rather than merely different: the platform is holding the bytes anyway,
     * so there is no separate read-back pass, and the object under the digest's key is never written
     * with bytes that have not been verified. If the digest does not match what the ticket claimed,
     * this attempt's own object is deleted and nothing else is touched — a client can decide neither
     * what another account's file contains nor whether it survives, which was the whole reason
     * verification exists.
     */
    async receiveUpload(actor: Actor, named: string, containerId: string, body: Readable): Promise<Blob> {
        await this.acl.requireActor(actor, containerId, "edit");
        const blobId = await this.ledger.canonical(named);
        const found = await this.ledger.row(blobId);

        // The ticket. `requestUpload` wrote it, which means this container asked for these bytes and
        // this is the role it asked for them in. Bytes for a blob no ticket was issued for are refused
        // — otherwise knowing a blob id would be enough to attach somebody else's upload to a
        // container of one's own, or to destroy theirs by sending something else in its place.
        const claim = await this.claimOf(blobId, containerId);
        if (!claim) {
            throw notFound("No such blob");
        }

        // Uploading twice is not an error: a client that retried a request whose response it never saw
        // must not be told its upload failed. Neither is uploading a file the instance already holds.
        // Both land here, and both are answered the same way — by reading the bytes and comparing them
        // with the ones already stored.
        //
        // **Compared, not hashed.** The digest brought the caller to this object; it is not evidence
        // that they hold what is in it. Two files that share a SHA-256 are not a thing anybody has
        // produced, and the cost of assuming they never will is that the assumption is load-bearing:
        // it would be the whole of what stands between one account and another account's file. So the
        // bytes are read to the end and matched against the stored object, and the reference is
        // written only if they are the same file.
        //
        // **Unless the stored object is gone.** A row that says `ready` over a key the store no longer
        // has — a bucket emptied by hand, an object collected by mistake — used to make this a 500 for
        // every later upload of the same file, for ever: the bytes were compared against nothing and
        // nothing was ever written. The uploader holds the file, the digest is verified below while
        // it streams, and the row is already the right one, so the honest answer is to store what
        // they sent and say so in the log.
        //
        // **Under the plain key, as the file it is** (security review 2026-09-17, L6). A compacted row
        // names `<key>.zst` and says `zstd`, and this path used to write the uploaded bytes to that key
        // and leave the row saying so: every read then failed in the decompressor, and every later
        // upload of the file was refused as different from the object. What is written here is the
        // file, so the row is made to say that — the key its digest names, `identity`, no stored size
        // — and the sweep may compact it again later.
        //
        // And not at all, when the object compaction replaced is still there. Within its grace period
        // the original sits under the plain key, verified long ago, and pointing the row back at it is
        // both cheaper than an upload and safer: writing over it would put unverified bytes over the
        // only good copy, and a digest that then failed to match would delete it.
        const canonical = BlobStorage.key(found.sha256);
        const { row, stored } = await this.locateStored(blobId, found, canonical);
        if (row.status === "ready" && !stored) {
            this.log.warn(
                { blobId, sha256: row.sha256, storageKey: row.storageKey },
                "the stored object of a ready blob is missing; storing this upload in its place"
            );
        }
        if (row.status === "ready" && stored) {
            return this.acceptDuplicate(row, body, blobId, containerId, claim.role);
        }
        return this.storeUpload(row, body, blobId, containerId, claim.role, canonical);
    }

    /**
     * The stored object behind a `ready` row, pointing the row back at the plain key first when the
     * object it names is gone but the one compaction replaced is still there. `stored` is undefined
     * for a pending row, and for a ready one whose bytes are gone.
     */
    private async locateStored(
        blobId: string,
        found: BlobRow,
        canonical: string
    ): Promise<{ row: BlobRow; stored: Awaited<ReturnType<BlobStorage["head"]>> }> {
        let row = found;
        let stored = row.status === "ready" ? await this.storage.head(row.storageKey) : undefined;
        if (row.status === "ready" && !stored && row.storageKey !== canonical) {
            const original = await this.storage.head(canonical);
            if (original && original.size === row.size) {
                const [restored] = await this.db
                    .update(blobs)
                    .set({ ...asPlainObject(canonical), updatedAt: new Date() })
                    .where(and(eq(blobs.id, row.id), eq(blobs.storageKey, row.storageKey)))
                    .returning();
                if (restored) {
                    this.log.warn(
                        { blobId, lost: row.storageKey, storageKey: canonical },
                        "the stored object of a ready blob is missing; pointed it back at the original"
                    );
                    row = restored;
                    stored = original;
                }
            }
        }
        return { row, stored };
    }

    /**
     * An upload of bytes the instance already holds: compared with the stored object, refused when
     * they differ, and otherwise recorded as a counted reference without writing anything.
     */
    private async acceptDuplicate(
        row: BlobRow,
        body: Readable,
        blobId: string,
        containerId: string,
        role: string
    ): Promise<Blob> {
        const identical = await this.objects.matchesStoredObject(row, body);
        if (!identical) {
            // Deliberately not destructive. The stored object belongs to whoever uploaded it and
            // is untouched; it is this upload that is refused.
            this.log.warn(
                { blobId, containerId, sha256: row.sha256 },
                "refused an upload whose bytes differ from the stored object of the same digest"
            );
            throw conflict("These bytes are not the file this digest already names");
        }
        const verified = await this.ledger.transaction(async (tx) => {
            await this.ledger.addReference(tx, row.id, containerId, role, true);
            await this.ledger.settleRefcount(tx, row.id);
            await this.ledger.touch(tx, containerId);
            return (await tx.select().from(blobs).where(eq(blobs.id, row.id)).limit(1))[0]!;
        });
        // The container has new indexable text, and on this path that is the only signal there
        // will be: extraction ran for somebody else's container long ago, and its "reindex
        // everyone referencing this blob" pass is over.
        await this.jobs.enqueue("index", { containerId }, { key: containerId, delay: indexDelay });
        this.log.debug({ blobId, containerId }, "deduplicated an upload against the stored bytes");
        return toDto(verified);
    }

    /**
     * The bytes streamed through to the store under a key of this attempt's own, hashed and counted as
     * they pass, and promoted to the key their digest names only once the digest matches.
     *
     * **Never straight to the digest's key** (security review 2026-12-14, M9). Every attempt for a
     * digest used to stream to the one canonical key, and a mismatch deleted that key: a second ticket
     * holder who held a garbage PUT open until somebody else's upload had been verified, then finished
     * it, overwrote the verified object and then deleted it — a `ready` row over nothing. Now an
     * attempt only ever writes and deletes its own key, and the canonical one is written by a
     * server-side copy, under the row's lock, of bytes already known to hash to it.
     *
     * The attempt's own object is deleted whatever happens; a process that dies first leaves it to the
     * collector, which recognises the prefix (`collectAbandonedUploads`, collector.ts).
     */
    private async storeUpload(
        row: BlobRow,
        body: Readable,
        blobId: string,
        containerId: string,
        role: string,
        canonical: string
    ): Promise<Blob> {
        const attempt = BlobStorage.uploadKey();
        try {
            const received = await this.writeVerified(row, body, attempt);
            return await this.promote(blobId, attempt, canonical, received, { containerId, role });
        } finally {
            await this.storage.delete(attempt).catch((error: unknown) => {
                this.log.warn({ err: error, blobId, attempt }, "could not delete an upload's own object");
            });
        }
    }

    /**
     * Writes the upload to `attempt` and answers how many bytes it was, or throws `badRequest` when the
     * store refused it or its digest is not the one the row names.
     *
     * A mismatch destroys nothing but the attempt (which the caller deletes). The pending row and every
     * other ticket on it stay: another account's honest upload of the file may be on its way, and the
     * row is the collector's to take if nobody ever finishes one.
     */
    private async writeVerified(row: BlobRow, body: Readable, attempt: string): Promise<number> {
        const { stream: digesting, hash, received } = digestingStream(body, row.size);
        try {
            await this.storage.write(attempt, digesting, row.contentType, row.size);
        } catch (error) {
            // A length that does not match the ticket lands here, as does a store that refused the
            // write. Either way nothing usable exists, and the pending row is left for the collector.
            this.log.warn(
                { err: error, blobId: row.id, received: received(), expected: row.size },
                "an upload could not be stored"
            );
            throw badRequest("The upload could not be stored");
        }
        const actual = hash.digest("hex");
        if (actual !== row.sha256) {
            this.log.warn(
                { blobId: row.id, claimed: row.sha256, actual },
                "rejected an upload whose digest did not match"
            );
            throw badRequest("The uploaded bytes do not match the digest that was claimed");
        }
        return received();
    }

    /**
     * Makes the verified bytes under `attempt` the blob's object, unless somebody else's upload got
     * there first — then they are compared with that object instead, as any duplicate is.
     *
     * Decided under the row's lock, so two verified attempts cannot both write the canonical key: the
     * first finds the row pending (or `ready` over an object the store has lost, the L6 case of
     * 17 September) and copies; the second waits, finds it `ready` over an object that is there, and
     * becomes a duplicate. The copy is inside the lock for that reason, and costs one store round trip.
     */
    private async promote(
        blobId: string,
        attempt: string,
        canonical: string,
        received: number,
        claim: { containerId: string; role: string }
    ): Promise<Blob> {
        const outcome = await this.ledger.transaction(
            async (tx): Promise<{ duplicate: BlobRow } | { verified: BlobRow }> => {
                const [row] = await tx.select().from(blobs).where(eq(blobs.id, blobId)).for("update");
                if (!row) {
                    // The pending row was collected while the bytes were on their way.
                    throw notFound("No such blob");
                }
                if (row.status === "ready" && (await this.storage.head(row.storageKey))) {
                    return { duplicate: row };
                }
                await this.storage.copy(attempt, canonical);
                return { verified: await this.markReady(tx, blobId, canonical, received, claim) };
            }
        );
        if ("duplicate" in outcome) {
            const { body } = await this.storage.read(attempt);
            return this.acceptDuplicate(outcome.duplicate, body, blobId, claim.containerId, claim.role);
        }
        await this.jobs.enqueue("extract", { blobId }, { key: blobId });
        this.log.info({ blobId, size: received, containerId: claim.containerId }, "stored and verified an upload");
        return toDto(outcome.verified);
    }

    /** The row made `ready` over the plain object under `canonical`, with the claim's reference counted. */
    private async markReady(
        tx: Transaction,
        blobId: string,
        canonical: string,
        received: number,
        claim: { containerId: string; role: string }
    ): Promise<BlobRow> {
        await this.ledger.addReference(tx, blobId, claim.containerId, claim.role, true);
        await this.ledger.touch(tx, claim.containerId);
        const [updated] = await tx
            .update(blobs)
            .set({
                status: "ready",
                // The count of what the platform actually received, rather than what it was told to
                // expect. They agree — the store enforces the length — but the row should record the
                // measurement, not the promise.
                size: received,
                refcount: referenceCount(blobId),
                // What was just written. For a pending row these are the values it already had; for
                // a ready row whose object was lost they are the correction L6 is about.
                ...asPlainObject(canonical),
                updatedAt: new Date()
            })
            .where(eq(blobs.id, blobId))
            .returning();
        return updated!;
    }

    /** The ticket `requestUpload` wrote for this container, verified or not. */
    private async claimOf(blobId: string, containerId: string): Promise<{ role: string } | undefined> {
        const [row] = await this.db
            .select({ role: blobReferences.role })
            .from(blobReferences)
            .where(and(eq(blobReferences.blobId, blobId), eq(blobReferences.containerId, containerId)))
            .limit(1);
        return row;
    }

    private async insertPending(actor: Actor, request: CreateUploadRequest, storageKey: string): Promise<BlobRow> {
        const [row] = await this.db
            .insert(blobs)
            .values({
                // The caller's name when it gave one (ADR 0227) — checked free in `requestUpload`.
                id: request.id ?? uuidv7(),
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
        return row ?? (await this.ledger.row((await this.ledger.byDigest(request.sha256))!.id));
    }

    /**
     * A later ticket for a digest whose bytes have not arrived yet — possibly another account's
     * (security review 2026-12-14, L19). It restarts the grace period and changes nothing the first
     * ticket said about the file, with two exceptions that cannot hurt its owner:
     *
     * - `size`, which the PUT is held to. The digest has exactly one length, so whichever ticket
     *   states it wrongly only makes its own upload fail; keeping the first one's instead would let a
     *   ticket with a wrong length block every honest upload of the file, for good, because each
     *   honest retry refreshes the clock the collector would otherwise take the row by.
     * - `safety`, only ever towards `unsafe`. A mirror that flags an attachment is not overruled by a
     *   ticket its sender took first; clearing the flag is `setSafety`'s, behind `edit`.
     *
     * `contentType` stays the first ticket's: it is the type every holder of the file is served.
     */
    private async refreshPending(blobId: string, request: CreateUploadRequest): Promise<BlobRow> {
        const [row] = await this.db
            .update(blobs)
            .set({
                size: request.size,
                ...(request.safety === "unsafe" && { safety: "unsafe" as const }),
                updatedAt: new Date()
            })
            .where(and(eq(blobs.id, blobId), eq(blobs.status, "pending")))
            .returning();
        return row ?? (await this.ledger.row(blobId));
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
}

/**
 * `body` piped through a counter and a SHA-256. The stream fails once more than `limit` bytes have
 * passed; `hash` digests exactly what was passed on, and `received()` is how many bytes that was.
 */
function digestingStream(body: Readable, limit: number): { stream: Transform; hash: Hash; received: () => number } {
    const hash = createHash("sha256");
    let received = 0;
    const stream = body.pipe(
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
    return { stream, hash, received: () => received };
}

/**
 * The encoding columns for a row whose object is the plain file under `key`.
 *
 * `compacted_at` goes back to null because the object it described is not the one there now, and
 * `superseded_key` is cleared only if it names `key`: the collector would otherwise delete the object
 * this row has just been pointed at, and any other debris it names is still debris.
 */
function asPlainObject(key: string) {
    return {
        storageKey: key,
        encoding: "identity" as const,
        storedSize: null,
        compactedAt: null,
        supersededKey: sql<string | null>`nullif(${blobs.supersededKey}, ${key})`
    };
}
