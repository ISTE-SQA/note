import { LoroDoc, VersionVector, type ImportStatus } from "loro-crdt";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Database, Queryable, Transaction } from "../db/index.js";
import { crdtSnapshots, crdtUpdates } from "../db/schema.js";
import type { Logger } from "../logger.js";

export type DocKind = "content" | "tree";

/**
 * The server is a **full CRDT peer**, not a relay (Note.md §3.2). It applies every update into a real
 * Loro document, which is what makes it possible to maintain the denormalised title, the search index,
 * the agent's text projection and server-side export without a browser being open anywhere.
 *
 * Storage is an append-only update log plus periodic snapshots. Loading is "newest snapshot, then
 * every update row still there". Compaction writes a fresh snapshot and drops the updates it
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
    /**
     * Settles when the document holds what the database held — at once for a document this process
     * made. Every caller of {@link CrdtService.entry} waits on it, including one that finds the entry
     * already registered: `exportFrom` and `version` take no lock, so without it the second of two
     * concurrent subscribers was handed the blank document and an empty version vector.
     */
    loaded: Promise<void>;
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

/**
 * A replica took in ops from the log that its subscribers were never relayed — a compaction or a
 * `catchUp` folding in rows the bus dropped, or a re-read of the log for ops it was holding pending.
 * `payload` is what to relay. ({@link CrdtService.resync} answers its own instead, because its caller
 * relays it.)
 *
 * `everywhere` is true when the other instances may lack the bytes too, not only this one's
 * subscribers: a write whose answer was lost after the database may have stored it, which nobody
 * relayed (see {@link CrdtService.applyUpdate}).
 */
export type RepairListener = (containerId: string, kind: DocKind, payload: Uint8Array, everywhere: boolean) => void;

/** How soon a replica holding ops it cannot place re-reads the log, and how far that backs off. */
const pendingRepairFirstMs = 1_000;
const pendingRepairMaxMs = 30_000;

/** A scheduled re-read of the log for a replica holding ops it cannot place yet. */
interface PendingRepair {
    timer: ReturnType<typeof setTimeout> | undefined;
    /** Per peer, the counter the replica must reach for everything it holds pending to be placed. */
    until: Map<string, number>;
    delayMs: number;
}

export interface AppliedUpdate {
    seq: bigint;
    /** The bytes to broadcast. Identical to the input; kept explicit so callers do not re-encode. */
    payload: Uint8Array;
}

const key = (containerId: string, kind: DocKind): string => `${containerId}:${kind}`;

/** True when `doc` already holds every op `encoded` names, so importing what it describes adds nothing. */
function covers(doc: LoroDoc, encoded: Uint8Array): boolean {
    try {
        const comparison = doc.oplogVersion().compare(VersionVector.decode(encoded));
        return comparison !== undefined && comparison >= 0;
    } catch {
        return false;
    }
}

/**
 * Imports what the replica was missing, synchronously. Answers the ops that were new to it — which
 * its subscribers were never relayed either — or undefined when the import added nothing.
 */
function foldIntoReplica(entry: Entry, missing: Uint8Array[]): Uint8Array | undefined {
    let repaired: Uint8Array | undefined;
    if (missing.length > 0) {
        const before = entry.doc.oplogVersion();
        entry.doc.importBatch(missing);
        if (entry.doc.oplogVersion().compare(before) !== 0) {
            // The replica was behind the log: what it just took in never reached its
            // subscribers either, and nothing else will send it now that the replica has it.
            entry.view = undefined;
            repaired = entry.doc.export({ mode: "update", from: before });
        }
    }
    return repaired;
}

/** One row of a document's update log. */
interface LogRow {
    seq: bigint;
    payload: Uint8Array;
}

/** Every update row a document's log still holds, oldest first. */
async function readUpdateLog(q: Queryable, containerId: string, kind: DocKind): Promise<LogRow[]> {
    return q
        .select({ seq: crdtUpdates.seq, payload: crdtUpdates.payload })
        .from(crdtUpdates)
        .where(and(eq(crdtUpdates.containerId, containerId), eq(crdtUpdates.docKind, kind)))
        .orderBy(asc(crdtUpdates.seq));
}

/** What a replica would have to import to hold these snapshots and rows: the snapshots it does not cover, then every row. */
function uncovered(
    doc: LoroDoc,
    snapshots: readonly { payload: Uint8Array; version: Uint8Array }[],
    rows: readonly LogRow[]
): Uint8Array[] {
    return [
        ...snapshots.filter((snapshot) => !covers(doc, snapshot.version)).map((s) => s.payload),
        ...rows.map((row) => row.payload)
    ];
}

/** The server's CRDT peer: loads, applies, persists and exports Loro documents, and says when one settles. */
export class CrdtService {
    private readonly entries = new Map<string, Entry>();
    private readonly settleListeners = new Set<SettleListener>();
    private readonly repairListeners = new Set<RepairListener>();
    /**
     * Documents with a write whose answer was lost: the version the replica had before it imported
     * that write. See {@link applyUpdate}.
     */
    private readonly inDoubt = new Map<string, VersionVector>();
    /** See {@link watchPending}. */
    private readonly pendingRepairs = new Map<string, PendingRepair>();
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
        for (const repair of this.pendingRepairs.values()) {
            clearTimeout(repair.timer);
        }
        this.pendingRepairs.clear();
        // Snapshot everything still dirty, so a restart does not have to replay a long update tail.
        for (const entry of [...this.entries.values()]) {
            // A settle that has not fired yet is dropped rather than forced: derived state is
            // recomputed from the document on the next edit anyway, and shutdown is not the moment to
            // start new database work.
            clearTimeout(entry.settleTimer);
            entry.settleTimer = undefined;
            if (entry.updatesSinceSnapshot > 0) {
                await this.snapshotOrLog(entry, "snapshot on shutdown failed");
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

    /**
     * What a new subscriber is handed: {@link exportFrom} and {@link version} read together, inside
     * the document's lock.
     *
     * Inside the lock because an update from another instance is relayed to this instance's sockets
     * the moment it arrives and imported only when the lock comes free — behind an `applyUpdate`
     * that is waiting on the database. A subscriber whose export ran in that gap got neither: not the
     * relay, because it was not subscribed yet, and not the export, because the import had not
     * happened. Taken in the lock, the export queues behind that import. The caller registers the
     * subscriber **before** calling this, so whatever is relayed afterwards reaches it as well (chaos
     * harness, `db-slow`: 108 updates held pending in every tab on the slow instance).
     */
    async exportForSubscriber(
        containerId: string,
        kind: DocKind,
        from: Uint8Array | undefined
    ): Promise<{ payload: Uint8Array; version: Uint8Array }> {
        const entry = await this.entry(containerId, kind);
        return this.withLock(entry, async () => ({
            payload: this.exportOf(entry, from),
            version: entry.doc.oplogVersion().encode()
        }));
    }

    /** Everything the client is missing, or a full snapshot when it has nothing. */
    async exportFrom(containerId: string, kind: DocKind, from: Uint8Array | undefined): Promise<Uint8Array> {
        return this.exportOf(await this.entry(containerId, kind), from);
    }

    private exportOf(entry: Entry, from: Uint8Array | undefined): Uint8Array {
        const containerId = entry.containerId;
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
     *
     * **A failed insert is not a write that did not happen.** The connection can break after
     * Postgres committed the row and before its answer arrived. The caller then rejects the update
     * and relays it to nobody, the replica is dropped (see {@link append}), and the next load reads
     * the row back — so the client's reconcile finds nothing to re-send, and the other instances and
     * this one's other subscribers never hear of those ops. Their later updates build on them and
     * wait in Loro as pending, and nothing else would ever repair it (chaos harness, `db-down`: one
     * instance and its tabs stuck 39 and 51 edits behind until a restart). So the version the
     * replica had before such a write is kept, and the first load after it relays everything the log
     * holds beyond that version, to this instance's subscribers and to the other instances.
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
        const before = entry.doc.oplogVersion();
        const status = entry.doc.import(payload);
        entry.view = undefined;

        let row: { seq: bigint } | undefined;
        try {
            [row] = await this.db
                .insert(crdtUpdates)
                .values({
                    containerId: entry.containerId,
                    docKind: entry.kind,
                    peer: peer ?? null,
                    payload
                })
                .returning({ seq: crdtUpdates.seq });
        } catch (error) {
            // The replica now holds ops the log does not, and nothing can take an import back out of
            // a Loro document. Kept, it would answer the client's next subscribe with a version vector
            // that already covers these ops, so the reconcile that is meant to re-send them would send
            // nothing, and they would reach the log only if a compaction happened to export them. So
            // the replica goes, and the next caller loads what was actually persisted (chaos harness,
            // `db-down`). What was actually persisted may include this update — see `applyUpdate` —
            // so the load that follows relays it. The earliest such version is the one that counts.
            const mapKey = key(entry.containerId, entry.kind);
            if (!this.inDoubt.has(mapKey)) {
                this.inDoubt.set(mapKey, before);
            }
            this.discard(entry);
            throw error;
        }
        this.watchPending(entry, status);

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
            const status = existing.doc.import(payload);
            existing.view = undefined;
            existing.lastAccess = Date.now();
            this.watchPending(existing, status);
        });
        // No settle is scheduled here on purpose: the instance that accepted the update derives from
        // it, and every instance doing so would have them writing the same rows over each other.
    }

    /**
     * Brings a resident replica up to what the database holds, and answers what that added — the
     * bytes to hand its subscribers — or `undefined` when it added nothing.
     *
     * The sync bus is Redis pub/sub, which delivers at most once: a message published while an
     * instance's subscription is down is not queued for it. Its replica then lacks another instance's
     * updates, every new subscriber is handed that replica, and no later message repairs it, because
     * Loro holds the later ones as pending until the missing ones arrive. The bus calls for this when
     * it reconnects (see `RedisBus`), on every resident document.
     *
     * Reads every snapshot and every remaining row, not only those above `throughSeq`: that number is
     * the last row this replica wrote or loaded, and the rows it missed are below it.
     */
    async resync(containerId: string, kind: DocKind): Promise<Uint8Array | undefined> {
        const existing = this.entries.get(key(containerId, kind));
        if (!existing) {
            return undefined;
        }
        return this.resyncEntry(existing);
    }

    private async resyncEntry(existing: Entry): Promise<Uint8Array | undefined> {
        const { containerId, kind } = existing;
        await existing.loaded;
        return this.withLock(existing, async () => {
            const snapshots = await this.db
                .select({ payload: crdtSnapshots.payload, version: crdtSnapshots.version })
                .from(crdtSnapshots)
                .where(and(eq(crdtSnapshots.containerId, containerId), eq(crdtSnapshots.docKind, kind)));
            const rows = await readUpdateLog(this.db, containerId, kind);
            const before = existing.doc.oplogVersion();
            const missing = uncovered(existing.doc, snapshots, rows);
            if (missing.length === 0) {
                return undefined;
            }
            existing.doc.importBatch(missing);
            const last = rows.at(-1)?.seq;
            if (last !== undefined && last > existing.throughSeq) {
                existing.throughSeq = last;
            }
            if (existing.doc.oplogVersion().compare(before) === 0) {
                return undefined;
            }
            existing.view = undefined;
            return existing.doc.export({ mode: "update", from: before });
        });
    }

    /** See {@link RepairListener}. `SyncHub` relays the bytes to the document's subscribers. */
    onRepaired(listener: RepairListener): () => void {
        this.repairListeners.add(listener);
        return () => {
            this.repairListeners.delete(listener);
        };
    }

    /** Every document this process holds in memory. */
    resident(): { containerId: string; kind: DocKind }[] {
        return [...this.entries.values()].map((entry) => ({ containerId: entry.containerId, kind: entry.kind }));
    }

    /** Drops a document from memory, e.g. because its container was deleted. */
    forget(containerId: string, kind: DocKind = "content"): void {
        const existing = this.entries.get(key(containerId, kind));
        clearTimeout(existing?.settleTimer);
        this.entries.delete(key(containerId, kind));
        this.dropPendingRepair(key(containerId, kind));
        this.inDoubt.delete(key(containerId, kind));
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

    private repaired(entry: Entry, payload: Uint8Array, everywhere: boolean): void {
        for (const listener of this.repairListeners) {
            listener(entry.containerId, entry.kind, payload, everywhere);
        }
    }

    /**
     * **A replica holding ops it cannot place has missed some, and re-reads the log for them.**
     *
     * Loro keeps an op whose dependencies it lacks as pending, and says so in the import's status. On
     * the server that means a relay never arrived — the bus dropped it on a link that stayed open, or
     * the instance that took the write never relayed it because its answer from the database was
     * lost (see {@link applyUpdate}) — and no later relay will bring it, because each one is only the
     * bytes of its own write. The log has it, or will in a moment: so the document is resynced after
     * a second, and again with back-off until every op held pending is placed, and whatever that adds
     * goes to this instance's subscribers, who are holding the same ops pending.
     */
    private watchPending(entry: Entry, status: ImportStatus): void {
        if (!status.pending || status.pending.size === 0) {
            return;
        }
        const mapKey = key(entry.containerId, entry.kind);
        let repair = this.pendingRepairs.get(mapKey);
        if (!repair) {
            repair = { timer: undefined, until: new Map(), delayMs: pendingRepairFirstMs };
            this.pendingRepairs.set(mapKey, repair);
        }
        for (const [peer, span] of status.pending) {
            repair.until.set(peer, Math.max(repair.until.get(peer) ?? 0, span.end));
        }
        this.scheduleRepair(mapKey, repair);
    }

    private scheduleRepair(mapKey: string, repair: PendingRepair): void {
        if (repair.timer) {
            return;
        }
        repair.timer = setTimeout(() => {
            repair.timer = undefined;
            void this.repairPending(mapKey, repair);
        }, repair.delayMs);
        repair.timer.unref?.();
    }

    private async repairPending(mapKey: string, repair: PendingRepair): Promise<void> {
        const entry = this.entries.get(mapKey);
        if (!entry || this.pendingRepairs.get(mapKey) !== repair) {
            // Dropped meanwhile: the next load reads the whole log, pending ops and all.
            this.pendingRepairs.delete(mapKey);
            return;
        }
        try {
            const delta = await this.resyncEntry(entry);
            if (delta) {
                this.repaired(entry, delta, false);
            }
        } catch (error) {
            this.log.error({ err: error, containerId: entry.containerId }, "failed to re-read the log for pending ops");
        }
        const version = entry.doc.oplogVersion();
        for (const [peer, end] of repair.until) {
            if ((version.get(peer as `${number}`) ?? 0) >= end) {
                repair.until.delete(peer);
            }
        }
        if (repair.until.size === 0) {
            this.pendingRepairs.delete(mapKey);
            return;
        }
        repair.delayMs = Math.min(repair.delayMs * 2, pendingRepairMaxMs);
        this.scheduleRepair(mapKey, repair);
    }

    private dropPendingRepair(mapKey: string): void {
        clearTimeout(this.pendingRepairs.get(mapKey)?.timer);
        this.pendingRepairs.delete(mapKey);
    }

    /** Unregisters `entry` if it is still the registered one, so the next caller loads afresh. */
    private discard(entry: Entry): void {
        const mapKey = key(entry.containerId, entry.kind);
        if (this.entries.get(mapKey) === entry) {
            clearTimeout(entry.settleTimer);
            this.entries.delete(mapKey);
            this.dropPendingRepair(mapKey);
        }
    }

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
            loaded: Promise.resolve(),
            settleTimer: undefined,
            settling: Promise.resolve(),
            view: undefined
        };
    }

    private async entry(containerId: string, kind: DocKind): Promise<Entry> {
        const existing = this.entries.get(key(containerId, kind));
        if (existing) {
            existing.lastAccess = Date.now();
            await existing.loaded;
            return existing;
        }

        const entry = this.blank(containerId, kind);
        // Registered before loading so two concurrent callers share one load rather than racing — and
        // they share it by waiting on `loaded`, not by being handed the entry while it is still blank.
        this.entries.set(key(containerId, kind), entry);

        entry.loaded = this.withLock(entry, () => this.load(entry));
        try {
            await entry.loaded;
        } catch (error) {
            // A load that failed is not a document: left registered, the blank entry would be served
            // to every later caller as though it were the loaded one, and updates built on it.
            this.discard(entry);
            throw error;
        }

        return entry;
    }

    /**
     * Reads a registered, still blank entry's snapshots and update log into its document, and relays
     * a write that was in doubt if the log turned out to hold it. Runs under the entry's lock.
     */
    private async load(entry: Entry): Promise<void> {
        const { containerId, kind } = entry;
        // Normally one: compaction deletes every snapshot it folded in. More than one is a
        // compaction from before that rule, and importing them all costs nothing it could lose.
        const snapshots = await this.db
            .select({ payload: crdtSnapshots.payload, throughSeq: crdtSnapshots.throughSeq })
            .from(crdtSnapshots)
            .where(and(eq(crdtSnapshots.containerId, containerId), eq(crdtSnapshots.docKind, kind)))
            .orderBy(asc(crdtSnapshots.createdAt));

        const batch: Uint8Array[] = [];
        for (const snapshot of snapshots) {
            batch.push(snapshot.payload);
            if (snapshot.throughSeq > entry.throughSeq) {
                entry.throughSeq = snapshot.throughSeq;
            }
        }

        // Every row still there, and not only those above the snapshot's watermark: compaction
        // deletes exactly the rows it folded in, so a row below the watermark is one it never saw —
        // an update whose `seq` was drawn before the snapshot's and committed after it.
        const updates = await readUpdateLog(this.db, containerId, kind);

        for (const update of updates) {
            batch.push(update.payload);
            if (update.seq > entry.throughSeq) {
                entry.throughSeq = update.seq;
            }
        }

        if (batch.length > 0) {
            entry.doc.importBatch(batch);
            entry.view = undefined;
        }
        entry.updatesSinceSnapshot = updates.length;
        entry.firstUnsnapshottedAt = updates.length > 0 ? Date.now() : undefined;

        // A write whose answer was lost may be in what was just read: relay it, here and to the
        // other instances, because nobody did (see `applyUpdate`).
        const mapKey = key(containerId, kind);
        const doubted = this.inDoubt.get(mapKey);
        if (doubted) {
            this.inDoubt.delete(mapKey);
            if (entry.doc.oplogVersion().compare(doubted) !== 0) {
                this.repaired(entry, entry.doc.export({ mode: "update", from: doubted }), true);
            }
        }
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
            const before = entry.doc.oplogVersion();
            entry.doc.importBatch(updates.map((update) => update.payload));
            entry.view = undefined;
            if (entry.doc.oplogVersion().compare(before) !== 0) {
                // Rows the bus never brought: the subscribers lack them too, and once the replica holds
                // them no resync will see them as missing — so they are relayed now or never.
                this.repaired(entry, entry.doc.export({ mode: "update", from: before }), false);
            }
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
     * Writes a snapshot and drops the updates it subsumes.
     *
     * **A snapshot holds everything it deletes**, which is not the same as everything this replica
     * holds. The replica is a cache kept in step by a best-effort bus (see {@link catchUp}), and its
     * `throughSeq` is only the last row *it* wrote or loaded: another instance's rows below that
     * number may never have reached it. Exporting the replica and deleting every row up to its
     * watermark — which is what this did — deleted those rows with nothing holding them. The chaos
     * harness found it (`bus-down`): an instance cut off from Redis for eight seconds
     * compacted, and the other instance's edits from those seconds were gone from the database.
     *
     * So, in one transaction, serialised per document by an advisory lock: fold in every update row
     * and every older snapshot first, then export, then delete exactly those rows and those
     * snapshots. Folding them into the replica also repairs the replica, which is the cheapest
     * catch-up there is. The lock is what makes "every older snapshot" true: two instances compacting
     * at once would otherwise each delete the other's snapshot without having read it.
     */
    private async writeSnapshot(entry: Entry): Promise<void> {
        const written = await this.db.transaction((tx) => this.compact(tx, entry));

        if (written.repaired) {
            this.repaired(entry, written.repaired, false);
        }
        if (written.throughSeq > entry.throughSeq) {
            entry.throughSeq = written.throughSeq;
        }
        entry.updatesSinceSnapshot = 0;
        entry.firstUnsnapshottedAt = undefined;
        this.log.debug(
            { containerId: entry.containerId, kind: entry.kind, throughSeq: written.throughSeq },
            "wrote CRDT snapshot"
        );
    }

    /**
     * {@link writeSnapshot}'s transaction: under the document's advisory lock, folds every update row
     * and older snapshot into the replica, writes the snapshot, and deletes exactly what it folded.
     */
    private async compact(
        tx: Transaction,
        entry: Entry
    ): Promise<{ throughSeq: bigint; repaired: Uint8Array | undefined }> {
        await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${`crdt-snapshot:${entry.containerId}:${entry.kind}`}))`
        );
        const snapshots = await tx
            .select({ id: crdtSnapshots.id, payload: crdtSnapshots.payload, version: crdtSnapshots.version })
            .from(crdtSnapshots)
            .where(and(eq(crdtSnapshots.containerId, entry.containerId), eq(crdtSnapshots.docKind, entry.kind)));
        const rows = await readUpdateLog(tx, entry.containerId, entry.kind);

        // Synchronous from here to the export, so nothing imports into the replica in between.
        const repaired = foldIntoReplica(entry, uncovered(entry.doc, snapshots, rows));
        const last = rows.at(-1)?.seq;
        const throughSeq = last !== undefined && last > entry.throughSeq ? last : entry.throughSeq;
        const payload = entry.doc.export({ mode: "snapshot" });
        const version = entry.doc.oplogVersion().encode();

        const id = uuidv7();
        await tx.insert(crdtSnapshots).values({
            id,
            containerId: entry.containerId,
            docKind: entry.kind,
            payload,
            version,
            throughSeq
        });
        if (rows.length > 0) {
            await tx.delete(crdtUpdates).where(
                inArray(
                    crdtUpdates.seq,
                    rows.map((row) => row.seq)
                )
            );
        }
        if (snapshots.length > 0) {
            await tx.delete(crdtSnapshots).where(
                inArray(
                    crdtSnapshots.id,
                    snapshots.map((snapshot) => snapshot.id)
                )
            );
        }
        return { throughSeq, repaired };
    }

    /**
     * {@link writeSnapshot}, with a failure logged as `failure` rather than thrown. Callers check that
     * the entry is dirty first, so a clean one is passed over without yielding.
     */
    private async snapshotOrLog(entry: Entry, failure: string): Promise<void> {
        await this.writeSnapshot(entry).catch((error: unknown) => {
            this.log.error({ err: error, containerId: entry.containerId }, failure);
        });
    }

    private async evictIdle(): Promise<void> {
        const cutoff = Date.now() - idleEvictionMs;
        for (const [mapKey, entry] of this.entries) {
            if (entry.lastAccess > cutoff) {
                continue;
            }
            if (entry.updatesSinceSnapshot > 0) {
                await this.snapshotOrLog(entry, "snapshot before eviction failed");
            }
            clearTimeout(entry.settleTimer);
            this.entries.delete(mapKey);
            this.dropPendingRepair(mapKey);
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
