import type { Changes } from "@note/protocol";
import { sql } from "drizzle-orm";
import type { Database } from "../db/index.js";
import { containers, crdtUpdates } from "../db/schema.js";
import type { AclService } from "./acl.js";

/**
 * What has changed on this instance since a watermark (ADR 0124).
 *
 * ### The clock
 *
 * One sequence, `note_change_seq`, drawn on by `container.rev` (through a trigger, so no write can
 * forget it) and by `crdt_update.seq`. So a single number orders every change the platform makes to a
 * container or to a document, and a reader that remembers one number can ask one question.
 *
 * That number is what the desktop copy was missing. Its walk re-asked the server for **every**
 * container's document on every pass — measured on the development instance: 54,812 live containers,
 * of which 563 have a document at all, so about 80,000 requests to find 563 things, each one answered
 * by loading a Loro document out of Postgres and exporting a snapshot. The copy already knew what it
 * held; it had no way to say so.
 *
 * ### The two things a feed like this cannot do, said here rather than found later
 *
 * **It cannot report a removal.** A hard-deleted row is not there to carry a `rev`, and no query over
 * a table can return what is not in it. Soft deletes *are* reported — the row is still there with
 * `deleted_at` set — and since ADR 0123 nearly every deletion is a soft one, so this is a good deal
 * rather than a hole. What is left (a `link`, a mirror's own delete, the purge at the end of the week)
 * is what a periodic full pass is for, and the reader is expected to keep doing one.
 *
 * **A sequence has gaps, and gaps can commit out of order.** A transaction can take `rev = 100` and
 * commit *after* one that took 101, so a reader that stores 101 never sees 100. The watermark is
 * therefore the highest value this answer actually **scanned**, not the sequence's current value —
 * which narrows the window without closing it. It is closed by the same full pass, and in practice a
 * row missed this way is reported by its next edit anyway. This is a copy-freshness mechanism, not a
 * ledger, and it is written down here so the next person does not have to rediscover which one.
 */
export class ChangeFeed {
    constructor(
        private readonly db: Database,
        private readonly acl: AclService
    ) {}

    async since(userId: string, watermark: number, limit: number): Promise<Changes> {
        // One more than asked for, which is how "there is more" is known without a second count.
        // `deleted_at` comes back as a string rather than a `Date`: a raw template has no column type
        // for the driver to parse against, which is the same reason the writes in this codebase carry
        // an explicit `::timestamptz`. Formatted below rather than trusted to have a method.
        const rowCandidates = await this.db.execute<{
            id: string;
            parent_id: string | null;
            deleted_at: string | Date | null;
            rev: string;
        }>(sql`
            select id, parent_id, deleted_at, rev
            from ${containers}
            where rev > ${watermark}
            order by rev asc
            limit ${limit + 1}
        `);

        const docCandidates = await this.db.execute<{ container_id: string; doc_kind: string; seq: string }>(sql`
            select distinct on (container_id, doc_kind) container_id, doc_kind, seq
            from ${crdtUpdates}
            where seq > ${watermark}
            order by container_id, doc_kind, seq asc
            limit ${limit + 1}
        `);

        const rowsTruncated = rowCandidates.length > limit;
        const docsTruncated = docCandidates.length > limit;
        const rowPage = rowCandidates.slice(0, limit);
        const docPage = docCandidates.slice(0, limit);

        /*
         * **The frontier of each side, and the watermark is the lower of the two.**
         *
         * A side that was not cut short has been read to the end of what exists, so it constrains
         * nothing; a side that was cut short constrains the answer to the last value it reached. Taking
         * the minimum is what stops a truncated document page being skipped because the row page
         * happened to run further.
         */
        const rowFrontier = rowsTruncated ? Number(rowPage[rowPage.length - 1]!.rev) : Number.POSITIVE_INFINITY;
        const docFrontier = docsTruncated ? Number(docPage[docPage.length - 1]!.seq) : Number.POSITIVE_INFINITY;
        const frontier = Math.min(rowFrontier, docFrontier);

        const scanned = Math.max(
            watermark,
            ...rowPage.map((row) => Number(row.rev)).filter((rev) => rev <= frontier),
            ...docPage.map((row) => Number(row.seq)).filter((seq) => seq <= frontier)
        );

        // Anything past the shared frontier belongs to the next answer, not this one.
        const rows = rowPage.filter((row) => Number(row.rev) <= frontier);
        const documents = docPage.filter((row) => Number(row.seq) <= frontier);

        /*
         * **Filtered after the scan, and the watermark is not.** The candidate set is what the clock
         * says changed; what this account may *see* of it is a separate question, answered for the
         * whole page in one walk. Advancing the watermark by what survived the filter would mean an
         * account that can read none of a busy region never gets past it.
         */
        const readable = await this.acl.filterReadable(userId, [
            ...new Set([...rows.map((row) => row.id), ...documents.map((row) => row.container_id)])
        ]);

        return {
            rows: rows
                .filter((row) => readable.has(row.id))
                .map((row) => ({
                    id: row.id,
                    parentId: row.parent_id,
                    deletedAt: row.deleted_at === null ? null : new Date(row.deleted_at).toISOString(),
                    rev: Number(row.rev)
                })),
            documents: documents
                .filter((row) => readable.has(row.container_id))
                .map((row) => ({ containerId: row.container_id, kind: row.doc_kind as "content" | "tree" })),
            watermark: scanned,
            now: await this.now(),
            complete: !rowsTruncated && !docsTruncated
        };
    }

    /**
     * The clock as far as **committed** rows go — what a reader that has just walked everything should
     * store.
     *
     * Two maxima over indexed columns rather than the sequence's `last_value`, and the difference
     * matters: `last_value` counts numbers handed out, including to transactions still in flight, so a
     * reader storing it would step over changes it could not possibly have seen yet.
     */
    async now(): Promise<number> {
        const rows = await this.db.execute<{ value: string }>(sql`
            select greatest(
                (select coalesce(max(rev), 0) from ${containers}),
                (select coalesce(max(seq), 0) from ${crdtUpdates})
            ) as value
        `);
        return Number(rows[0]?.value ?? 0);
    }
}
