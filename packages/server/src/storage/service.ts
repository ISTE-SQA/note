import type { AccountStorage, StorageTypeUsage } from "@note/protocol";
import { sql } from "drizzle-orm";
import type { Database } from "../db/index.js";
import type { Jobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";

/** How often the deltas are offered to the fold. A reader is exact either way; this bounds the log. */
const foldIntervalMs = 60 * 1000;

/**
 * How many delta rows one statement folds. A bound for the first fold after a long outage, which
 * would otherwise be one `delete … returning` over everything written while nothing was folding.
 */
const foldBatch = 10_000;

/** How old a count may get before the rotation takes it from scratch again, and how many per tick. */
const recountAfter = "1 day";
const recountBatch = 5;

/** Serialises folds across instances. Arbitrary, and only compared with itself. */
const foldLock = 0x6e6f7465_0163;

export interface StorageDeps {
    db: Database;
    jobs: Jobs;
    log: Logger;
}

interface CountedRow extends Record<string, unknown> {
    type: string;
    trashed: boolean;
    containers: string | number;
    document_bytes: string | number;
    file_bytes: string | number;
}

/**
 * What an account stores, by container type (ADR 0163).
 *
 * The counting is the database's: triggers append signed deltas on every write that changes what an
 * account holds (`drizzle/0002_storage_usage.sql`), and this class does the three things around them
 * — reads the counts, folds the deltas into them, and recounts accounts from scratch on a slow
 * rotation so that anything the triggers could not see does not stay wrong.
 */
export class StorageService {
    constructor(private readonly deps: StorageDeps) {}

    /**
     * Registers the fold. A keyed job off an unreferenced interval, like the trash sweep and the orphan
     * collector beside it: several instances ticking produce one fold, and a test run is never held
     * open by the timer.
     */
    start(): void {
        this.deps.jobs.register("storage", async () => {
            await this.fold();
            await this.recountStale();
        });
        setInterval(() => {
            void this.deps.jobs.enqueue("storage", {}, { key: "storage" });
        }, foldIntervalMs).unref();
    }

    /**
     * The account as it stands: folded counts plus whatever has not been folded yet.
     *
     * **Exact at the moment of the read**, whether or not a fold has run — the deltas are part of the
     * answer rather than a lag behind it. That is what lets the fold be lazy without the page ever
     * showing a file that was deleted a minute ago.
     */
    async read(userId: string): Promise<AccountStorage> {
        const counted = await this.deps.db.execute<CountedRow>(sql`
            select type, trashed, sum(containers) as containers, sum(document_bytes) as document_bytes,
                   sum(file_bytes) as file_bytes
            from (
                select type, trashed, containers, document_bytes, file_bytes
                from storage_usage where user_id = ${userId}
                union all
                select type, trashed, containers, document_bytes, file_bytes
                from storage_usage_delta where user_id = ${userId}
            ) as counted
            group by type, trashed
        `);

        const types: StorageTypeUsage[] = [];
        const trash = { containers: 0, documentBytes: 0, fileBytes: 0 };
        for (const row of counted) {
            const usage = {
                containers: Number(row.containers),
                documentBytes: Number(row.document_bytes),
                fileBytes: Number(row.file_bytes)
            };
            if (row.trashed) {
                trash.containers += usage.containers;
                trash.documentBytes += usage.documentBytes;
                trash.fileBytes += usage.fileBytes;
            } else if (usage.containers > 0 || usage.documentBytes > 0 || usage.fileBytes > 0) {
                types.push({ type: row.type, ...usage });
            }
        }
        types.sort(
            (a, b) =>
                b.documentBytes + b.fileBytes - (a.documentBytes + a.fileBytes) ||
                b.containers - a.containers ||
                a.type.localeCompare(b.type)
        );

        /*
         * The files once each, which the counts cannot say: a delta knows a reference was added, not
         * whether this account already had those bytes somewhere else. Read from the base tables, and
         * bounded by the account's references rather than by the instance — `blob_reference` is
         * indexed by container and `container` by owner.
         */
        const [files] = await this.deps.db.execute<{ count: string | number; bytes: string | number }>(sql`
            select count(*) as count, coalesce(sum(b.size), 0) as bytes
            from blob b
            where b.id in (
                select r.blob_id from blob_reference r join container c on c.id = r.container_id
                where c.owner_id = ${userId} and r.verified
            )
        `);

        return {
            types,
            trash,
            files: { count: Number(files?.count ?? 0), bytes: Number(files?.bytes ?? 0) },
            measuredAt: new Date().toISOString()
        };
    }

    /**
     * Adds the pending deltas into the counts, in batches. Returns how many deltas it folded.
     *
     * The advisory lock is what makes two folds on two instances safe: without it both would upsert
     * the same count rows in whatever order their deletes returned them, which is a deadlock waiting
     * for two busy accounts.
     */
    async fold(): Promise<number> {
        let folded = 0;
        for (;;) {
            const moved = await this.deps.db.transaction(async (tx) => {
                await tx.execute(sql`select pg_advisory_xact_lock(${foldLock})`);
                const [result] = await tx.execute<{ moved: string | number }>(sql`
                    with moved as (
                        delete from storage_usage_delta
                        where id in (select id from storage_usage_delta order by id limit ${foldBatch})
                        returning user_id, type, trashed, containers, document_bytes, file_bytes
                    ),
                    summed as (
                        select user_id, type, trashed, sum(containers) as containers,
                               sum(document_bytes) as document_bytes, sum(file_bytes) as file_bytes
                        from moved
                        -- An account that no longer exists has nothing to be counted against.
                        where exists (select 1 from "user" u where u.id = moved.user_id)
                        group by user_id, type, trashed
                    ),
                    upserted as (
                        insert into storage_usage (user_id, type, trashed, containers, document_bytes, file_bytes)
                        select user_id, type, trashed, containers, document_bytes, file_bytes from summed
                        on conflict (user_id, type, trashed) do update set
                            containers = storage_usage.containers + excluded.containers,
                            document_bytes = storage_usage.document_bytes + excluded.document_bytes,
                            file_bytes = storage_usage.file_bytes + excluded.file_bytes,
                            updated_at = now()
                    )
                    select count(*) as moved from moved
                `);
                return Number(result?.moved ?? 0);
            });
            folded += moved;
            if (moved < foldBatch) {
                break;
            }
        }
        if (folded > 0) {
            // A type an account no longer has anything of. A small table — accounts × types × two — so
            // sweeping it whole is cheaper than working out which rows the fold just emptied.
            await this.deps.db.execute(sql`
                delete from storage_usage where containers = 0 and document_bytes = 0 and file_bytes = 0
            `);
        }
        return folded;
    }

    /**
     * Counts one account from the base tables and replaces what the triggers maintained.
     *
     * **`repeatable read`**, so the deltas it throws away and the tables it counts are one snapshot:
     * a delta is committed in the same transaction as the write it describes, so the deltas visible to
     * this snapshot are exactly the writes the count includes. A fold or a write that races it on the
     * same rows is a serialization failure, and the count is simply taken again.
     */
    async recount(userId: string): Promise<void> {
        for (let attempt = 1; ; attempt += 1) {
            try {
                await this.deps.db.transaction(
                    async (tx) => {
                        await tx.execute(sql`delete from storage_usage_delta where user_id = ${userId}`);
                        await tx.execute(sql`delete from storage_usage where user_id = ${userId}`);
                        await tx.execute(sql`
                            insert into storage_usage (user_id, type, trashed, containers, document_bytes, file_bytes)
                            select ${userId}, type, trashed, containers, document_bytes, file_bytes
                            from note_storage_counted(${userId})
                        `);
                        await tx.execute(sql`
                            insert into storage_recount (user_id, recounted_at) values (${userId}, now())
                            on conflict (user_id) do update set recounted_at = now()
                        `);
                    },
                    { isolationLevel: "repeatable read" }
                );
                return;
            } catch (error) {
                const code = (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
                // 40001: the snapshot lost a race. 23505: a fold inserted a count row this is inserting.
                if ((code === "40001" || code === "23505") && attempt < 4) {
                    continue;
                }
                throw error;
            }
        }
    }

    /** The rotation: the accounts counted longest ago, a few per tick. Returns how many it counted. */
    async recountStale(): Promise<number> {
        const due = await this.deps.db.execute<{ id: string }>(sql`
            select u.id from "user" u left join storage_recount r on r.user_id = u.id
            where r.recounted_at is null or r.recounted_at < now() - ${recountAfter}::interval
            order by r.recounted_at asc nulls first
            limit ${recountBatch}
        `);
        for (const { id } of due) {
            try {
                await this.recount(id);
            } catch (error) {
                this.deps.log.error({ err: error, userId: id }, "recounting an account's storage failed");
            }
        }
        return due.length;
    }
}
