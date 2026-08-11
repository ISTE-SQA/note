import { LoroDoc, VersionVector } from "loro-crdt";
import { and, asc, desc, eq, gt, lt, lte } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Database } from "../db/index.js";
import { crdtSnapshots, crdtUpdates } from "../db/schema.js";
import type { Logger } from "../logger.js";

export type DocKind = "content" | "tree";

/**
 * The server is a **full CRDT peer**, not a relay (Note.md §3.2). It applies every update into a real
 * Loro document, which is what makes it possible to maintain the denormalised title, the search index,
 * the agent's text projection and server-side export without a browser being open anywhere.
 *
 * Storage is an append-only update log plus periodic snapshots. Loading is "newest snapshot, then
 * every update above its watermark". Compaction writes a fresh snapshot and drops the updates it
 * subsumes; full history is explicitly not a product feature, so nothing has to be kept forever.
 */

/** Write a snapshot after this many updates, or this long after the first un-snapshotted one. */
const snapshotAfterUpdates = 200;
const snapshotAfterMs = 30_000;
/** Documents nobody has touched for this long are dropped from memory; they reload from disk. */
const idleEvictionMs = 5 * 60_000;

interface Entry {
    doc: LoroDoc;
    containerId: string;
    kind: DocKind;
    /** Highest `crdt_update.seq` this in-memory document has seen. */
    throughSeq: bigint;
    updatesSinceSnapshot: number;
    firstUnsnapshottedAt: number | undefined;
    lastAccess: number;
    /** Serialises loads and applications for one document; Loro documents are not reentrant. */
    lock: Promise<unknown>;
}

export interface AppliedUpdate {
    seq: bigint;
    /** The bytes to broadcast. Identical to the input; kept explicit so callers do not re-encode. */
    payload: Uint8Array;
}

const key = (containerId: string, kind: DocKind): string => `${containerId}:${kind}`;

export class CrdtService {
    private readonly entries = new Map<string, Entry>();
    private evictionTimer: ReturnType<typeof setInterval> | undefined;

    constructor(
        private readonly db: Database,
        private readonly log: Logger
    ) {}

    start(): void {
        this.evictionTimer ??= setInterval(() => void this.evictIdle(), 60_000);
        this.evictionTimer.unref?.();
    }

    async stop(): Promise<void> {
        clearInterval(this.evictionTimer);
        this.evictionTimer = undefined;
        // Snapshot everything still dirty, so a restart does not have to replay a long update tail.
        for (const entry of [...this.entries.values()]) {
            if (entry.updatesSinceSnapshot > 0) {
                await this.writeSnapshot(entry).catch((error: unknown) => {
                    this.log.error({ err: error, containerId: entry.containerId }, "snapshot on shutdown failed");
                });
            }
        }
        this.entries.clear();
    }

    /**
     * The document, loaded if necessary. Callers must not hold on to it across awaits — take what you
     * need and let go, because eviction may drop it.
     */
    async document(containerId: string, kind: DocKind = "content"): Promise<LoroDoc> {
        const entry = await this.entry(containerId, kind);
        return entry.doc;
    }

    /** Everything the client is missing, or a full snapshot when it has nothing. */
    async exportFrom(containerId: string, kind: DocKind, from: Uint8Array | undefined): Promise<Uint8Array> {
        const entry = await this.entry(containerId, kind);
        if (!from) {
            return entry.doc.export({ mode: "snapshot" });
        }
        let version: VersionVector;
        try {
            version = VersionVector.decode(from);
        } catch {
            // A version vector we cannot parse is not worth failing the subscribe over; the client
            // gets a full snapshot and converges anyway.
            this.log.debug({ containerId }, "unparseable version vector; sending a full snapshot");
            return entry.doc.export({ mode: "snapshot" });
        }
        return entry.doc.export({ mode: "update", from: version });
    }

    async version(containerId: string, kind: DocKind = "content"): Promise<Uint8Array> {
        const entry = await this.entry(containerId, kind);
        return entry.doc.oplogVersion().encode();
    }

    /**
     * Applies a client's update and persists it. Persisting first would risk storing something the
     * document rejects; applying first would risk losing an accepted update on a crash. Applying then
     * persisting in the same critical section is the compromise: a crash between the two loses at most
     * the last update, and the client still holds it and resends on reconnect.
     */
    async applyUpdate(
        containerId: string,
        kind: DocKind,
        payload: Uint8Array,
        peer: string | undefined
    ): Promise<AppliedUpdate> {
        const entry = await this.entry(containerId, kind);
        return this.withLock(entry, async () => {
            entry.doc.import(payload);

            const [row] = await this.db
                .insert(crdtUpdates)
                .values({
                    containerId,
                    docKind: kind,
                    peer: peer ?? null,
                    payload
                })
                .returning({ seq: crdtUpdates.seq });

            entry.throughSeq = row!.seq;
            entry.updatesSinceSnapshot += 1;
            entry.firstUnsnapshottedAt ??= Date.now();
            entry.lastAccess = Date.now();

            if (this.shouldSnapshot(entry)) {
                // Deliberately not awaited: the caller is on the hot path of a keystroke.
                void this.writeSnapshot(entry).catch((error: unknown) => {
                    this.log.error({ err: error, containerId }, "snapshot failed");
                });
            }

            return { seq: row!.seq, payload };
        });
    }

    /**
     * Applies a change made by the server itself (a title edit through REST, an import from an
     * external mirror) and returns the update to broadcast, or undefined if nothing changed.
     */
    async mutate(
        containerId: string,
        kind: DocKind,
        mutation: (doc: LoroDoc) => void
    ): Promise<AppliedUpdate | undefined> {
        const entry = await this.entry(containerId, kind);
        return this.withLock(entry, async () => {
            const before = entry.doc.oplogVersion();
            mutation(entry.doc);
            entry.doc.commit();
            const update = entry.doc.export({ mode: "update", from: before });
            if (update.length === 0) {
                return undefined;
            }

            const [row] = await this.db
                .insert(crdtUpdates)
                .values({ containerId, docKind: kind, peer: "server", payload: update })
                .returning({ seq: crdtUpdates.seq });

            entry.throughSeq = row!.seq;
            entry.updatesSinceSnapshot += 1;
            entry.firstUnsnapshottedAt ??= Date.now();
            entry.lastAccess = Date.now();
            return { seq: row!.seq, payload: update };
        });
    }

    /**
     * Folds an update produced elsewhere (another server instance, arriving over Redis) into the
     * local copy without persisting it again — the instance that accepted it already did.
     */
    async absorb(containerId: string, kind: DocKind, payload: Uint8Array): Promise<void> {
        const existing = this.entries.get(key(containerId, kind));
        if (!existing) {
            // Not resident here, so there is nothing to keep in step; it will load from the log.
            return;
        }
        await this.withLock(existing, async () => {
            existing.doc.import(payload);
            existing.lastAccess = Date.now();
        });
    }

    /** Drops a document from memory, e.g. because its container was deleted. */
    forget(containerId: string, kind: DocKind = "content"): void {
        this.entries.delete(key(containerId, kind));
    }

    get residentCount(): number {
        return this.entries.size;
    }

    // --- internals ---------------------------------------------------------------------------------

    private async entry(containerId: string, kind: DocKind): Promise<Entry> {
        const existing = this.entries.get(key(containerId, kind));
        if (existing) {
            existing.lastAccess = Date.now();
            return existing;
        }

        const entry: Entry = {
            doc: new LoroDoc(),
            containerId,
            kind,
            throughSeq: 0n,
            updatesSinceSnapshot: 0,
            firstUnsnapshottedAt: undefined,
            lastAccess: Date.now(),
            lock: Promise.resolve()
        };
        // Registered before loading so two concurrent callers share one load rather than racing.
        this.entries.set(key(containerId, kind), entry);

        await this.withLock(entry, async () => {
            const [snapshot] = await this.db
                .select()
                .from(crdtSnapshots)
                .where(and(eq(crdtSnapshots.containerId, containerId), eq(crdtSnapshots.docKind, kind)))
                .orderBy(desc(crdtSnapshots.createdAt))
                .limit(1);

            const batch: Uint8Array[] = [];
            if (snapshot) {
                batch.push(snapshot.payload);
                entry.throughSeq = snapshot.throughSeq;
            }

            const updates = await this.db
                .select({ seq: crdtUpdates.seq, payload: crdtUpdates.payload })
                .from(crdtUpdates)
                .where(
                    and(
                        eq(crdtUpdates.containerId, containerId),
                        eq(crdtUpdates.docKind, kind),
                        gt(crdtUpdates.seq, entry.throughSeq)
                    )
                )
                .orderBy(asc(crdtUpdates.seq));

            for (const update of updates) {
                batch.push(update.payload);
                entry.throughSeq = update.seq;
            }

            if (batch.length > 0) {
                entry.doc.importBatch(batch);
            }
            entry.updatesSinceSnapshot = updates.length;
            entry.firstUnsnapshottedAt = updates.length > 0 ? Date.now() : undefined;
        });

        return entry;
    }

    private shouldSnapshot(entry: Entry): boolean {
        if (entry.updatesSinceSnapshot >= snapshotAfterUpdates) {
            return true;
        }
        return entry.firstUnsnapshottedAt !== undefined && Date.now() - entry.firstUnsnapshottedAt >= snapshotAfterMs;
    }

    /**
     * Writes a snapshot and drops the updates it subsumes. Deleting the old rows in the same
     * transaction is safe because the snapshot's watermark is exactly the highest seq folded in.
     */
    private async writeSnapshot(entry: Entry): Promise<void> {
        const throughSeq = entry.throughSeq;
        const payload = entry.doc.export({ mode: "snapshot" });
        const version = entry.doc.oplogVersion().encode();

        await this.db.transaction(async (tx) => {
            await tx.insert(crdtSnapshots).values({
                id: uuidv7(),
                containerId: entry.containerId,
                docKind: entry.kind,
                payload,
                version,
                throughSeq
            });
            await tx
                .delete(crdtUpdates)
                .where(
                    and(
                        eq(crdtUpdates.containerId, entry.containerId),
                        eq(crdtUpdates.docKind, entry.kind),
                        lte(crdtUpdates.seq, throughSeq)
                    )
                );
            // Superseded snapshots are dead weight; keeping only the newest keeps loading O(1).
            await tx
                .delete(crdtSnapshots)
                .where(
                    and(
                        eq(crdtSnapshots.containerId, entry.containerId),
                        eq(crdtSnapshots.docKind, entry.kind),
                        lt(crdtSnapshots.throughSeq, throughSeq)
                    )
                );
        });

        entry.updatesSinceSnapshot = 0;
        entry.firstUnsnapshottedAt = undefined;
        this.log.debug({ containerId: entry.containerId, kind: entry.kind, throughSeq }, "wrote CRDT snapshot");
    }

    private async evictIdle(): Promise<void> {
        const cutoff = Date.now() - idleEvictionMs;
        for (const [mapKey, entry] of this.entries) {
            if (entry.lastAccess > cutoff) {
                continue;
            }
            if (entry.updatesSinceSnapshot > 0) {
                await this.writeSnapshot(entry).catch((error: unknown) => {
                    this.log.error({ err: error, containerId: entry.containerId }, "snapshot before eviction failed");
                });
            }
            this.entries.delete(mapKey);
        }
    }

    /**
     * Serialises work on one document. Loro documents are mutable and not reentrant, and two
     * concurrent imports on the same document interleave in ways that are very hard to debug later.
     */
    private withLock<T>(entry: Entry, work: () => Promise<T>): Promise<T> {
        const run = entry.lock.then(work, work);
        // Swallow rejections on the chain itself so one failure does not poison every later caller.
        entry.lock = run.catch(() => undefined);
        return run;
    }
}
