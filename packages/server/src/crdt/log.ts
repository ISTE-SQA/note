import { VersionVector, type LoroDoc } from "loro-crdt";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Database, Queryable, Transaction } from "../db/index.js";
import { crdtSnapshots, crdtUpdates } from "../db/schema.js";
import type { Entry } from "./replica.js";
import type { DocKind } from "./service.js";

/*
 * The persisted log (ADR 0110): a document's update rows and snapshots as the database holds them —
 * reading them, what a replica lacks of them, how far they go, and the compaction transaction that
 * folds the rows into a fresh snapshot. A module of its own because none of it is about keeping a
 * replica resident; `CrdtService` decides when, and this is what is read and written.
 */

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
export async function readUpdateLog(q: Queryable, containerId: string, kind: DocKind): Promise<LogRow[]> {
    return q
        .select({ seq: crdtUpdates.seq, payload: crdtUpdates.payload })
        .from(crdtUpdates)
        .where(and(eq(crdtUpdates.containerId, containerId), eq(crdtUpdates.docKind, kind)))
        .orderBy(asc(crdtUpdates.seq));
}

/** What a replica would have to import to hold these snapshots and rows: the snapshots it does not cover, then every row. */
export function uncovered(
    doc: LoroDoc,
    snapshots: readonly { payload: Uint8Array; version: Uint8Array }[],
    rows: readonly LogRow[]
): Uint8Array[] {
    return [
        ...snapshots.filter((snapshot) => !covers(doc, snapshot.version)).map((s) => s.payload),
        ...rows.map((row) => row.payload)
    ];
}

/**
 * `CrdtService.writeSnapshot`'s transaction: under the document's advisory lock, folds every update row
 * and older snapshot into the replica, writes the snapshot, and deletes exactly what it folded.
 */
export async function compactIntoSnapshot(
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

/** `CrdtService.logPosition`'s query: the log's head or the snapshot's watermark, whichever is further. */
export async function readLogPosition(db: Database, containerId: string, kind: DocKind): Promise<string> {
    // The snapshot's watermark as well as the log's head, because compaction *deletes* the
    // updates a snapshot subsumes: `max(seq)` alone falls back to 0 the moment a document is
    // snapshotted, and a version that goes backwards is worse than no version at all — it lets a
    // cache keyed on it hand back what that key meant the first time round.
    const [row] = await db.execute<{ version: string }>(sql`
            select greatest(
                coalesce((select max(seq) from ${crdtUpdates}
                          where container_id = ${containerId}::uuid and doc_kind = ${kind}::crdt_doc_kind), 0),
                coalesce((select max(through_seq) from ${crdtSnapshots}
                          where container_id = ${containerId}::uuid and doc_kind = ${kind}::crdt_doc_kind), 0)
            )::text as version
        `);
    return row?.version ?? "0";
}

/** `CrdtService.logPositions`'s query: {@link readLogPosition} for many containers in one round trip. */
export async function readLogPositions(
    db: Database,
    containerIds: readonly string[],
    kind: DocKind
): Promise<Map<string, string>> {
    const asked = [...new Set(containerIds)];
    if (asked.length === 0) {
        return new Map();
    }
    const rows = await db.execute<{ container_id: string; version: string }>(sql`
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
