import { LoroDoc, VersionVector } from "loro-crdt";
import { and, asc, desc, eq, gt, lt, lte, sql } from "drizzle-orm";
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
 * subsumes — so the **row count** is bounded and the history is not: a snapshot is
 * `export({ mode: "snapshot" })`, which carries the whole oplog, and compaction folds the rows into it
 * rather than dropping what they said.
 *
 * **That is deliberate (ADR 0110), and it is the opposite of what this comment used to claim.** The
 * shallow variant would truncate history at a frontier, and the desktop is a real Loro peer holding
 * durable offline edits (ADR 0042) — so the ancestor a returning replica merges against is one we do
 * not know we can spare unless we record where every replica is. Worse, the failure is quiet:
 * {@link CrdtService.exportFrom} across a truncated frontier does not throw, it answers with a
 * plausible small diff that leaves the replica silently stale. What is bounded instead is what a
 * *write* costs — see CLAUDE.md §3, "a growing value must never be the unit of a repeated write".
 *
 * Anyone reaching for `shallow-snapshot` adds the guard in `exportFrom` **first**: `crdt_snapshot`
 * already stores an encoded `oplogVersion`, and a replica behind it needs a full snapshot rather than
 * a diff.
 */

/** Write a snapshot after this many updates, or this long after the first un-snapshotted one. */
const snapshotAfterUpdates = 200;
const snapshotAfterMs = 30_000;
/** Documents nobody has touched for this long are dropped from memory; they reload from disk. */
const idleEvictionMs = 5 * 60_000;
/**
 * How long a document has to go without an update before it counts as settled. Typing produces an
 * update every few hundred milliseconds, so this is the pause between a burst and the next one — long
 * enough that deriving state is not on the keystroke path, short enough that a sidebar title appears
 * while the user is still looking at the document.
 */
const settleQuietMs = 400;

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
    /** Pending settle notification, reset by every update in the burst. */
    settleTimer: ReturnType<typeof setTimeout> | undefined;
    /** Serialises settle listeners for one document, so two never derive from it at once. */
    settling: Promise<unknown>;
    /**
     * One caller-owned value derived from this document, kept across the server's own mutations and
     * dropped the moment anything imports into it. See {@link CrdtService.view}.
     */
    view: unknown;
}

/** A document that has gone quiet after a burst of updates. */
export interface SettledDocument {
    containerId: string;
    kind: DocKind;
}

export type SettleListener = (event: SettledDocument) => void | Promise<void>;

export interface AppliedUpdate {
    seq: bigint;
    /** The bytes to broadcast. Identical to the input; kept explicit so callers do not re-encode. */
    payload: Uint8Array;
}

const key = (containerId: string, kind: DocKind): string => `${containerId}:${kind}`;

export class CrdtService {
    private readonly entries = new Map<string, Entry>();
    private readonly settleListeners = new Set<SettleListener>();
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
            // A settle that has not fired yet is dropped rather than forced: derived state is
            // recomputed from the document on the next edit anyway, and shutdown is not the moment to
            // start new database work.
            clearTimeout(entry.settleTimer);
            entry.settleTimer = undefined;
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

    /**
     * The document, guaranteed to carry everything the log holds up to `position`.
     *
     * {@link document} answers with this process's replica, which is the right answer for a peer
     * relaying edits: it is being kept in step by the sync bus and a moment behind is a moment. It is
     * the wrong answer for anything that *derives* something durable — the text projection, and
     * through it the search index — because the bus is best-effort and asynchronous, and a derivation
     * made from a replica that has not caught up yet is written down as though it were the truth.
     *
     * Cheap when there is nothing to do, which is the common case: the caller has already read the
     * log's head to key its cache on, and this compares two numbers before it goes anywhere.
     */
    async documentThrough(containerId: string, position: string, kind: DocKind = "content"): Promise<LoroDoc> {
        const entry = await this.entry(containerId, kind);
        if (entry.throughSeq < BigInt(position)) {
            await this.catchUp(containerId, kind);
        }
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
        return this.withLock(entry, () => this.append(entry, payload, peer));
    }

    /**
     * The first update of a document that has none — a container's content, written by the create
     * that made it a moment ago (ADR 0223).
     *
     * {@link applyUpdate} would load the document first, which is two queries — the snapshot and the
     * log — that cannot find anything for a container whose row was inserted in this request, and
     * thirteen pasted tables paid for twenty-six of them. Nothing can have written the document in
     * between, because nobody has been told the container exists. A document this process already
     * holds is not new, whatever the caller thinks, and goes the ordinary way.
     */
    async begin(
        containerId: string,
        kind: DocKind,
        payload: Uint8Array,
        peer: string | undefined
    ): Promise<AppliedUpdate> {
        if (this.entries.has(key(containerId, kind))) {
            return this.applyUpdate(containerId, kind, payload, peer);
        }
        const entry = this.blank(containerId, kind);
        this.entries.set(key(containerId, kind), entry);
        return this.withLock(entry, () => this.append(entry, payload, peer));
    }

    /** Applies and persists one update, inside the entry's lock — {@link applyUpdate} and {@link begin}. */
    private async append(entry: Entry, payload: Uint8Array, peer: string | undefined): Promise<AppliedUpdate> {
        entry.doc.import(payload);
        entry.view = undefined;

        const [row] = await this.db
            .insert(crdtUpdates)
            .values({
                containerId: entry.containerId,
                docKind: entry.kind,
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
                this.log.error({ err: error, containerId: entry.containerId }, "snapshot failed");
            });
        }
        this.scheduleSettle(entry);

        return { seq: row!.seq, payload };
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
            this.scheduleSettle(entry);
            return { seq: row!.seq, payload: update };
        });
    }

    /**
     * A value derived from a document and kept beside it, rebuilt only when the document has changed
     * from outside.
     *
     * The one caller is {@link TreeService}, and what it keeps here is a `ContainerTree` — the
     * containerId-to-node index a structural write has to have. Building that index walks every node
     * in the document, so a create in a thirteen-thousand-node tree spent 25ms on it and a create in
     * a hundred-thousand-node one would spend far more: a cost paid per write that grows with the
     * size of the whole tree, which is exactly the shape a workspace accumulates over years.
     *
     * **The invalidation is the whole design.** A held index is correct only while the document
     * changes through the very object holding it — `place` and `detach` keep it current as they go.
     * Anything arriving from elsewhere (a client's update, a peer's, a re-read of the log) can add or
     * remove nodes the index has never seen, so every import path above drops this slot rather than
     * trying to patch it. Losing it costs one rebuild; keeping a stale one would place a container
     * under a node that is no longer there.
     *
     * Must be called with the document resident and locked — that is, from inside a {@link mutate}
     * mutation, which is the only place a caller has the document in its hands anyway.
     */
    view<T>(containerId: string, kind: DocKind, build: (doc: LoroDoc) => T): T {
        const entry = this.entries.get(key(containerId, kind));
        if (!entry) {
            // Unreachable from `mutate`, whose entry is resident for the duration of the callback.
            throw new Error(`No resident document to derive a view from: ${containerId} (${kind})`);
        }
        const existing = entry.view as T | undefined;
        if (existing !== undefined) {
            return existing;
        }
        const built = build(entry.doc);
        entry.view = built;
        return built;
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
            existing.view = undefined;
            existing.lastAccess = Date.now();
        });
        // No settle is scheduled here on purpose: the instance that accepted the update derives from
        // it, and every instance doing so would have them writing the same rows over each other.
    }

    /** Drops a document from memory, e.g. because its container was deleted. */
    forget(containerId: string, kind: DocKind = "content"): void {
        const existing = this.entries.get(key(containerId, kind));
        clearTimeout(existing?.settleTimer);
        this.entries.delete(key(containerId, kind));
    }

    /**
     * Runs `listener` once a document has gone quiet after a burst of updates, and returns a function
     * that unregisters it. This is the seam everything derived from a document hangs off — the title,
     * the reference mirror, and the search index when it lands (Note.md D2).
     *
     * Debounced rather than per-update because deriving parses the whole document: doing it on every
     * keystroke would parse a page per character typed. Debounced rather than polled because a poll
     * would have to walk every resident document to find the one that changed.
     */
    onSettled(listener: SettleListener): () => void {
        this.settleListeners.add(listener);
        return () => {
            this.settleListeners.delete(listener);
        };
    }

    /**
     * Runs a pending settle now instead of waiting out the quiet period, and resolves once every
     * listener has finished. Tests use it to observe derived state without sleeping; nothing on the
     * request path needs it.
     */
    async settleNow(containerId: string, kind: DocKind = "content"): Promise<void> {
        const entry = this.entries.get(key(containerId, kind));
        if (!entry) {
            return;
        }
        clearTimeout(entry.settleTimer);
        entry.settleTimer = undefined;
        await this.notifySettled(entry);
    }

    get residentCount(): number {
        return this.entries.size;
    }

    // --- internals ---------------------------------------------------------------------------------

    /** An empty document's entry, not yet registered. */
    private blank(containerId: string, kind: DocKind): Entry {
        return {
            doc: new LoroDoc(),
            containerId,
            kind,
            throughSeq: 0n,
            updatesSinceSnapshot: 0,
            firstUnsnapshottedAt: undefined,
            lastAccess: Date.now(),
            lock: Promise.resolve(),
            settleTimer: undefined,
            settling: Promise.resolve(),
            view: undefined
        };
    }

    private async entry(containerId: string, kind: DocKind): Promise<Entry> {
        const existing = this.entries.get(key(containerId, kind));
        if (existing) {
            existing.lastAccess = Date.now();
            return existing;
        }

        const entry = this.blank(containerId, kind);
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
                entry.view = undefined;
            }
            entry.updatesSinceSnapshot = updates.length;
            entry.firstUnsnapshottedAt = updates.length > 0 ? Date.now() : undefined;
        });

        return entry;
    }

    /**
     * Re-reads whatever has been written to a document's update log since this instance last looked.
     *
     * A loaded document is a **cache**, kept in step by the sync bus: another instance accepts an
     * update, publishes it, and `applyRemote` folds it in. That is the fast path and it is the right
     * one for editing, because the alternative is a query per keystroke.
     *
     * It is the wrong one for anything that is *repairing* something. A background job exists because
     * a message may have been missed — that is the whole of what the search sweep is compensating for
     * — so a repair that reads the cache can confidently rewrite a row from a copy that is behind the
     * database. The symptom is the worst kind: an index row that looks fresh, is wrong, and is never
     * looked at again because its timestamp says it is current.
     *
     * One query, and only what is above the watermark. Callers on a hot path should not use it.
     */
    async catchUp(containerId: string, kind: DocKind = "content"): Promise<void> {
        const entry = await this.entry(containerId, kind);
        await this.withLock(entry, async () => {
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
            if (updates.length === 0) {
                return;
            }
            entry.doc.importBatch(updates.map((update) => update.payload));
            entry.view = undefined;
            entry.throughSeq = updates.at(-1)!.seq;
            entry.updatesSinceSnapshot += updates.length;
            entry.firstUnsnapshottedAt ??= Date.now();
            entry.lastAccess = Date.now();
        });
    }

    /**
     * How far the **persisted** log for a document goes, as a decimal string, or `"0"` for one that
     * has never been written to. Not to be confused with {@link version}, which is this process's
     * loaded document's Loro version vector — the thing a client syncs against.
     *
     * Read from the log rather than from a loaded document on purpose: this is the question "what
     * does the database say this container is", asked by callers that have to key a cache on the
     * answer ({@link TextProjectionService}). A loaded document's `throughSeq` is this process's
     * opinion, and a process whose opinion is stale is exactly the case that needs asking.
     */
    async logPosition(containerId: string, kind: DocKind = "content"): Promise<string> {
        // The snapshot's watermark as well as the log's head, because compaction *deletes* the
        // updates a snapshot subsumes: `max(seq)` alone falls back to 0 the moment a document is
        // snapshotted, and a version that goes backwards is worse than no version at all — it lets a
        // cache keyed on it hand back what that key meant the first time round.
        const [row] = await this.db.execute<{ version: string }>(sql`
            select greatest(
                coalesce((select max(seq) from ${crdtUpdates}
                          where container_id = ${containerId}::uuid and doc_kind = ${kind}::crdt_doc_kind), 0),
                coalesce((select max(through_seq) from ${crdtSnapshots}
                          where container_id = ${containerId}::uuid and doc_kind = ${kind}::crdt_doc_kind), 0)
            )::text as version
        `);
        return row?.version ?? "0";
    }

    /**
     * {@link logPosition}, for many containers in one query.
     *
     * The text projection keys its cache on this, so it is asked for **every** container of a batched
     * read whether or not the answer is then a cache hit — a hundred round trips to build a hundred
     * keys, before a single character of text was produced. `unnest` with a correlated subquery per
     * id is the same two index lookups each, in one round trip.
     *
     * An id with no updates and no snapshot answers `"0"`, exactly as the single-container form does,
     * so a caller does not have to tell "nothing yet" apart from "not asked".
     */
    async logPositions(containerIds: readonly string[], kind: DocKind = "content"): Promise<Map<string, string>> {
        const asked = [...new Set(containerIds)];
        if (asked.length === 0) {
            return new Map();
        }
        const rows = await this.db.execute<{ container_id: string; version: string }>(sql`
            select
                asked.id::text as container_id,
                greatest(
                    coalesce((select max(seq) from ${crdtUpdates}
                              where container_id = asked.id and doc_kind = ${kind}::crdt_doc_kind), 0),
                    coalesce((select max(through_seq) from ${crdtSnapshots}
                              where container_id = asked.id and doc_kind = ${kind}::crdt_doc_kind), 0)
                )::text as version
            from unnest(${sql.param(asked)}::uuid[]) as asked(id)
        `);
        return new Map(rows.map((row) => [row.container_id, row.version]));
    }

    /** Restarts the quiet period. The last update of a burst is the one whose timer survives. */
    private scheduleSettle(entry: Entry): void {
        if (this.settleListeners.size === 0) {
            return;
        }
        clearTimeout(entry.settleTimer);
        entry.settleTimer = setTimeout(() => {
            entry.settleTimer = undefined;
            void this.notifySettled(entry);
        }, settleQuietMs);
        entry.settleTimer.unref?.();
    }

    /**
     * Notifies the listeners, one settle at a time per document. Deliberately not inside
     * {@link withLock}: a listener reads the document and then writes SQL, and holding the document
     * lock across a database round trip would stall the next keystroke behind it.
     */
    private notifySettled(entry: Entry): Promise<void> {
        const event: SettledDocument = { containerId: entry.containerId, kind: entry.kind };
        const run = entry.settling.then(async () => {
            for (const listener of [...this.settleListeners]) {
                try {
                    await listener(event);
                } catch (error) {
                    // Derived state is a projection: losing one round of it must never affect the
                    // document itself, so this is logged and the next settle recomputes from scratch.
                    this.log.error({ err: error, ...event }, "a settle listener failed");
                }
            }
        });
        entry.settling = run.catch(() => undefined);
        return run;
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
            clearTimeout(entry.settleTimer);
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
