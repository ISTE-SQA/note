import type { Blob } from "@note/protocol";
import { eq, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { ContainerChangeEvent } from "../containers/service.js";
import type { Database, Queryable, Transaction } from "../db/index.js";
import { blobAliases, blobReferences, blobs, containers, type BlobRow } from "../db/schema.js";
import { notFound } from "../http/errors.js";

/**
 * The blob ledger: the rows every write path in `BlobService` shares — looking a blob up by its id,
 * its alias or its digest, writing and promoting references, keeping `refcount` equal to what the
 * reference table says, and saying on the clock that a container's files changed.
 *
 * A module of its own because the upload path, the platform's own writes and the detach path all
 * keep the same books, and the announcements those writes make go through one door,
 * {@link BlobLedger.transaction}, which holds them per transaction until that transaction commits.
 */
export class BlobLedger {
    constructor(private readonly db: Database) {}

    /**
     * The id of the row a name refers to: itself, or the blob it is an alias of (ADR 0227).
     *
     * Asked at every public door that takes a blob id from outside, and nowhere inside them — past
     * the door the id is the row's, so a query below never has to know aliases exist.
     */
    async canonical(blobId: string): Promise<string> {
        const [alias] = await this.db
            .select({ blobId: blobAliases.blobId })
            .from(blobAliases)
            .where(eq(blobAliases.id, blobId))
            .limit(1);
        return alias?.blobId ?? blobId;
    }

    /** The row with this id, or undefined. */
    async byId(blobId: string): Promise<BlobRow | undefined> {
        const [row] = await this.db.select().from(blobs).where(eq(blobs.id, blobId)).limit(1);
        return row;
    }

    /** The row with this id; throws `notFound` when there is none. */
    async row(blobId: string): Promise<BlobRow> {
        const row = await this.byId(blobId);
        if (!row) {
            throw notFound("No such blob");
        }
        return row;
    }

    /** The row for this digest, whatever its status, or undefined. */
    async byDigest(sha256: string): Promise<BlobRow | undefined> {
        const [row] = await this.db.select().from(blobs).where(eq(blobs.sha256, sha256)).limit(1);
        return row;
    }

    /**
     * Writes the reference, or promotes one that is already there.
     *
     * `verified` is the whole of the difference between a ticket and a file: a claim written when the
     * upload was requested is `false`, and only the two paths in `receiveUpload` (uploads.ts) that have
     * actually seen the bytes promote it. A verified reference is never demoted — `or` rather than an
     * assignment — so a retried upload cannot take a container's own file away from it.
     *
     * The refcount is not touched here. It is recomputed from the rows by {@link settleRefcount},
     * which is the only arithmetic that cannot drift out of step with what the table says.
     */
    async addReference(
        tx: Queryable,
        blobId: string,
        containerId: string,
        role: string,
        verified: boolean
    ): Promise<void> {
        await tx
            .insert(blobReferences)
            .values({ id: uuidv7(), blobId, containerId, role, verified })
            .onConflictDoUpdate({
                target: [blobReferences.blobId, blobReferences.containerId, blobReferences.role],
                set: { verified: sql`${blobReferences.verified} or ${verified}` }
            });
    }

    /**
     * Runs `work` in a transaction of its own and, once it has committed, announces every container
     * {@link touch} marked inside it. A transaction that throws announces nothing: it changed nothing.
     *
     * **The queue is the transaction's, not the ledger's.** It used to be one array per ledger, drained
     * by whichever caller settled next — so a caller whose transaction committed announced the
     * containers a second, still-open transaction had touched, a listener that fetched one was
     * answered with the row as it was before that transaction, and the second caller's own settle then
     * found nothing to say. A rolled-back transaction's events stayed queued for the next one to send.
     */
    async transaction<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
        const queued: ContainerChangeEvent[] = [];
        const result = await this.db.transaction(async (tx) => {
            this.pending.set(tx, queued);
            return work(tx);
        });
        for (const event of queued) {
            this.announceChange?.(event);
        }
        return result;
    }

    /**
     * Says on the clock that this container changed, because its files did (ADR 0103). `tx` must be a
     * transaction opened by {@link transaction}, which announces the change after it commits; any
     * other throws before writing, because a touch nobody would announce is the bug this prevents.
     *
     * **Nothing else said it.** `blob_reference` has no revision and the container row is not written
     * when one is added or removed, so attaching a file to a container was a change no feed reported
     * and no reader could learn about: every other client went on showing the listing it had until
     * something unrelated happened to that container. Invisible while a listing was fetched on demand
     * and fatal once it is pushed, because a push only ever fires for a row that moved.
     *
     * A bare `update`. The `container_rev` trigger sets both `rev` and `updated_at` — see the
     * migration on why those are one statement — so this is the whole of it, and it goes in the
     * caller's transaction so that "the file is attached" and "the container changed" are one fact.
     *
     * The container's modification time therefore moves when somebody attaches a file to it, which is
     * the honest answer: a mail with an attachment added is a mail that is not what it was.
     */
    async touch(tx: Transaction, containerId: string): Promise<void> {
        const queued = this.pending.get(tx);
        if (!queued) {
            throw new Error("BlobLedger.touch needs a transaction opened by BlobLedger.transaction");
        }
        const [row] = await tx
            .update(containers)
            .set({ updatedAt: new Date() })
            .where(eq(containers.id, containerId))
            .returning({ parentId: containers.parentId });
        if (row) {
            queued.push({ containerId, parentId: row.parentId, change: "updated" });
        }
    }

    /**
     * What each open transaction has queued, keyed by the transaction itself. Announced **after** it
     * commits, by {@link transaction}, and not before: a listener that asked the server for the
     * container it had just been told about would be answered from outside the transaction, and would
     * read the row as it was. It is the same reason nothing else in this codebase announces from inside
     * a `db.transaction`. Weak, so a transaction that is done with is not held.
     */
    private readonly pending = new WeakMap<Transaction, ContainerChangeEvent[]>();

    /** Points the announcements {@link transaction} makes at `announce` (see `BlobService.attachChanged`). */
    attachChanged(announce: (event: ContainerChangeEvent) => void): void {
        this.announceChange = announce;
    }

    private announceChange: ((event: ContainerChangeEvent) => void) | undefined;

    /** Makes `refcount` say what the reference table says. Counts verified references and no others. */
    async settleRefcount(tx: Queryable, blobId: string): Promise<void> {
        await tx
            .update(blobs)
            .set({ refcount: referenceCount(blobId), updatedAt: new Date() })
            .where(eq(blobs.id, blobId));
    }
}

/**
 * The refcount recomputed from the reference rows. Used only where a blob's status changes, never in
 * the collector's scan — that is the whole reason the column exists (ADR 0005).
 */
export function referenceCount(blobId: string) {
    return sql<number>`(select count(*)::int from ${blobReferences}
        where ${blobReferences.blobId} = ${blobId} and ${blobReferences.verified})`;
}

/** A blob row as the wire's `Blob`. */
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
