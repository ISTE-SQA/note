import { and, eq, isNotNull, lt } from "drizzle-orm";
import type { Config } from "../config.js";
import type { Database } from "../db/index.js";
import { blobs } from "../db/schema.js";
import type { Logger } from "../logger.js";
import { uploadPrefix, uploadStartedAt, type BlobStorage } from "./storage.js";

/** How many orphans one sweep deletes. The next sweep takes the rest; nothing here is urgent. */
const gcBatchSize = 500;

/** How long an upload attempt's own object may stay: a day, far longer than any upload takes. */
const uploadLease = 24 * 60 * 60 * 1000;

/**
 * The collector (ADR 0005): deletes the objects nothing points at any more — blobs whose last
 * reference went away, and the objects compaction replaced — once their grace period is up, and the
 * objects of upload attempts a process died in the middle of.
 *
 * A module of its own because it is the one place objects are destroyed, and its ordering rule
 * (the object first, the row re-checked in its own delete) is what keeps that safe.
 */
export class OrphanCollector {
    constructor(
        private readonly db: Database,
        private readonly storage: BlobStorage,
        private readonly config: Config,
        private readonly log: Logger
    ) {}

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
        collected += await this.collectSuperseded(cutoff);
        collected += await this.collectAbandonedUploads();
        return collected;
    }

    /**
     * Deletes the objects of upload attempts a process never finished with (security review
     * 2026-12-14, M9).
     *
     * Every attempt is written under a key of its own and removed by the request that wrote it,
     * whatever the outcome — so what is left under {@link uploadPrefix} is a process that died between
     * the write and that delete. No row names these keys; the key itself says when the attempt began,
     * and one older than {@link uploadLease} is not still arriving. A fixed lease rather than the
     * grace period, which a test or an operator may set to seconds while a large upload is in flight.
     */
    private async collectAbandonedUploads(): Promise<number> {
        const cutoff = Date.now() - uploadLease;
        let keys: string[];
        try {
            keys = await this.storage.list(uploadPrefix);
        } catch (error) {
            this.log.warn({ err: error }, "could not list abandoned uploads");
            return 0;
        }
        const abandoned = keys.filter((key) => (uploadStartedAt(key) ?? cutoff) < cutoff).slice(0, gcBatchSize);
        let collected = 0;
        for (const key of abandoned) {
            try {
                await this.storage.delete(key);
                collected += 1;
            } catch (error) {
                this.log.warn({ err: error, key }, "could not delete an abandoned upload");
            }
        }
        if (collected > 0) {
            this.log.info({ collected }, "collected objects of abandoned uploads");
        }
        return collected;
    }

    /**
     * Deletes the objects compaction replaced, once their grace period is up (ADR 0005).
     *
     * Compaction repoints the row at a new key and leaves the old object where it is, precisely so
     * that a reader holding the old row reads the object that row describes. The old object then has
     * nothing pointing at it, and `superseded_key` is the note to come back for it. The same grace
     * period as an orphan, for the same reason: a request that read the row a moment before the
     * repoint is still in flight, and a day is longer than any of them.
     */
    private async collectSuperseded(cutoff: Date): Promise<number> {
        const debris = await this.db
            .select({ id: blobs.id, key: blobs.supersededKey })
            .from(blobs)
            .where(and(isNotNull(blobs.supersededKey), lt(blobs.updatedAt, cutoff)))
            .limit(gcBatchSize);

        let collected = 0;
        for (const row of debris) {
            try {
                await this.storage.delete(row.key!);
            } catch (error) {
                this.log.warn({ err: error, blobId: row.id }, "could not delete a superseded object");
                continue;
            }
            // Cleared whatever happens next: the object is gone, and a note that outlives it is a
            // delete this sweep would attempt for ever.
            await this.db.update(blobs).set({ supersededKey: null }).where(eq(blobs.id, row.id));
            collected += 1;
        }
        if (collected > 0) {
            this.log.info({ collected }, "collected objects that compaction replaced");
        }
        return collected;
    }
}
