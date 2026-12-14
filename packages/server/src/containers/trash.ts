import type { PurgeResult, TrashEntry, TrashPage } from "@note/protocol";
import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm";
import type { Config } from "../config.js";
import type { Database } from "../db/index.js";
import { containers } from "../db/schema.js";
import { badRequest } from "../http/errors.js";
import type { Jobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";
import type { AclService } from "./acl.js";
import type { ContainerService } from "./service.js";
import { toDto } from "./service/dto.js";

/**
 * How often the retention sweep is offered to the queue. Well under the shortest retention the config
 * will take (a day), so a container is never late by more than this plus however long the queue is.
 */
const sweepIntervalMs = 60 * 60 * 1000;

/**
 * How many trash entries one sweep purges. A bound rather than a tuning knob: the first sweep on an
 * instance that has never had one has as many entries as it has ever deleted — 18,500 on the
 * development instance when this was written — and the sweep must not be a single transaction that
 * size, nor hold a connection for minutes.
 */
const sweepBatch = 50;

export interface TrashDeps {
    db: Database;
    acl: AclService;
    containers: ContainerService;
    jobs: Jobs;
    config: Config;
    log: Logger;
}

/**
 * The trash, and the end of it (ADR 0123).
 *
 * Every deleted container is `deleted_at` on its own row and `deleted_by` on the **subject** of the
 * delete — the one somebody actually asked to remove, as opposed to the five hundred that went with
 * it. So an entry here is a *delete*, not a row, and the two questions this service answers are the
 * two that column was added for: what did I delete, and what is old enough to go.
 *
 * ### Why there is a sweep at all
 *
 * `container.deleted_at` is the only soft delete in the schema, and until this existed nothing ever
 * cleared it: the development instance held roughly 18,500 containers behind it. A soft delete with
 * no end is not a trash can, it is a table that grows forever and a set of rows every query has to
 * remember to exclude. The retention window is what makes "deleted" eventually mean deleted.
 *
 * ### Why it is shaped like the blob collector
 *
 * `BlobService.collectOrphans` solved this problem once already — a periodic, batched, idempotent
 * pass over rows that aged out — and this is the same shape on purpose, down to the unreferenced
 * interval and the keyed job. Several server instances ticking produce one sweep because the job is
 * keyed; nothing keeps a test process alive because the timer is `unref`'d.
 */
export class TrashService {
    constructor(private readonly deps: TrashDeps) {}

    /** Registers the sweep. Called once by the app, like every other background handler. */
    start(): void {
        this.deps.jobs.register("trash", async () => {
            await this.collect();
        });

        // A local interval enqueuing a keyed job, exactly as `BlobService` does: scheduling a BullMQ
        // repeat would mean reaching past the `Jobs` interface into the queue implementation, and a
        // keyed job means several instances ticking at once still produce one sweep. Unreferenced so
        // it can never be the reason a process — or a test run — refuses to exit.
        setInterval(() => {
            void this.deps.jobs.enqueue("trash", {}, { key: "trash" });
        }, sweepIntervalMs).unref();
    }

    /** How long a container stays in the trash, in days. */
    get retentionDays(): number {
        return this.deps.config.TRASH_RETENTION_DAYS;
    }

    /**
     * What this person deleted, newest first.
     *
     * **`deleted_by = me`, not "everything I can read that is deleted".** A trashed container stays
     * readable by whoever could read it — `AclService.resolve` says so on purpose, and that is what
     * lets an owner restore what a collaborator trashed. But a *listing* on that rule would fill the
     * owner's panel with somebody else's afternoon of tidying, and this panel is an emergency restore
     * rather than an audit log. So the permission stays where it was and the listing is personal:
     * anyone who could read it may still restore it by id, exactly as before.
     */
    async list(userId: string, options: { after?: string; limit: number }): Promise<TrashPage> {
        const rows = await this.deps.db
            .select()
            .from(containers)
            .where(
                and(
                    eq(containers.deletedBy, userId),
                    isNotNull(containers.deletedAt),
                    // After the cursor's row in *this* order, not after its id. The two used to differ:
                    // `id < cursor` against an order by delete time skipped every entry deleted before
                    // the cursor but created after it, and repeated the ones created before it.
                    ...(options.after
                        ? [
                              sql`(${containers.deletedAt}, ${containers.id}) < (select c.deleted_at, c.id from ${containers} c where c.id = ${options.after})`
                          ]
                        : [])
                )
            )
            // uuidv7 ids sort by creation, which is not the delete order — so the cursor is the id and
            // the *order* is the delete, with the id breaking ties inside one bulk delete.
            .orderBy(desc(containers.deletedAt), desc(containers.id))
            .limit(options.limit + 1);

        const page = rows.slice(0, options.limit);
        const items: TrashEntry[] = [];
        for (const row of page) {
            // Resolved, and the answer is the entry's own existence. An account that deleted something
            // and then lost its grant on it — the share taken back, the grant it came through moved
            // away — may not restore it, and this used to hand them the title, the type and the
            // config anyway and call it `edit` (security review 2026-09-17, L4). Absence is how every
            // other read in the platform answers that.
            const permission = await this.deps.acl.resolve(userId, row.id);
            if (!permission) {
                continue;
            }
            items.push({
                container: toDto(row, permission),
                contained: await this.contained(row.id),
                path: await this.pathTo(userId, row.parentId),
                deletedAt: row.deletedAt!.toISOString(),
                purgeAt: new Date(row.deletedAt!.getTime() + this.retentionDays * 86_400_000).toISOString()
            });
        }

        return {
            items,
            nextCursor: rows.length > options.limit ? page[page.length - 1]!.id : null,
            retentionDays: this.retentionDays
        };
    }

    /**
     * Deletes one trash entry for good, now.
     *
     * `edit`, like every other write on a container, and then one extra question: the container has to
     * **be** in the trash. Purging something live would be a delete with no confirmation and no trash
     * behind it, reached by calling the wrong route — so it is refused rather than treated as a
     * shortcut.
     */
    async purge(userId: string, containerId: string): Promise<PurgeResult> {
        await this.deps.acl.require(userId, containerId, "edit");
        const row = await this.deps.containers.row(containerId);
        if (row.deletedAt === null) {
            throw badRequest("That container is not in the trash. Delete it first.");
        }
        const purged = await this.deps.containers.purgeSubtree(containerId);
        this.deps.log.info({ containerId, userId, purged }, "a trash entry was purged by hand");
        return { purged };
    }

    /**
     * Empties this person's trash.
     *
     * **Theirs, and only theirs.** `deleted_by` is the whole of the scope: an instance-wide empty is a
     * different button with a different blast radius and does not exist. Everything the loop touches
     * is something this account deleted, and `purgeSubtree` re-checks nothing because the entry
     * already said who owned the gesture.
     */
    async empty(userId: string): Promise<PurgeResult> {
        let purged = 0;
        for (;;) {
            const batch = await this.deps.db
                .select({ id: containers.id })
                .from(containers)
                .where(and(eq(containers.deletedBy, userId), isNotNull(containers.deletedAt)))
                .orderBy(asc(containers.deletedAt))
                .limit(sweepBatch);
            if (batch.length === 0) {
                break;
            }
            for (const entry of batch) {
                purged += await this.deps.containers.purgeSubtree(entry.id);
            }
        }
        this.deps.log.info({ userId, purged }, "a trash was emptied");
        return { purged };
    }

    /**
     * The retention sweep: everything whose window has closed, a batch at a time.
     *
     * **It collects the top of every trashed region, not every subject.** `deleted_by` is the wrong
     * key here, and measurably so: it says whose *trash listing* a row belongs in, and there are two
     * whole classes of trashed row that belong in nobody's.
     *
     * - Everything deleted before this column existed. The development instance held 21,053 trashed
     *   containers and **none** of them had a subject, so a sweep keyed on `deleted_by` would have
     *   swept nothing at all on the one instance it was written for.
     * - Every delete a **plugin service** makes. A service is not a person and leaves `deleted_by`
     *   null, so a mirror trashing a message the remote dropped would have produced a row that no
     *   listing shows and no sweep ever reaches: a soft delete with no end, which is the single thing
     *   this design exists to prevent.
     *
     * A *region top* — trashed, with a parent that is null, alive, or gone — is the same row a subject
     * is for a person's delete, and is defined for the two cases above as well. It is also stable
     * under nesting: a page trashed on its own is a top until the folder around it is trashed too, at
     * which point the folder is the top and the page goes when it goes, which is the right way round.
     *
     * `deleted_by` keeps its other job — {@link list} and {@link empty} are still "what I deleted".
     */
    async collect(): Promise<number> {
        const cutoff = new Date(Date.now() - this.retentionDays * 86_400_000);
        const due = await this.deps.db.execute<{ id: string }>(sql`
            select c.id
            from ${containers} c
            left join ${containers} p on p.id = c.parent_id
            where c.deleted_at is not null
              and c.deleted_at < ${cutoff.toISOString()}::timestamptz
              and (c.parent_id is null or p.id is null or p.deleted_at is null)
            order by c.deleted_at asc
            limit ${sweepBatch}
        `);

        let purged = 0;
        for (const entry of due) {
            try {
                purged += await this.deps.containers.purgeSubtree(entry.id);
            } catch (error) {
                // One entry that will not go must not stop the rest: the next sweep tries it again,
                // and a container that fails every time is a bug to find rather than a reason to stop
                // collecting everything else.
                this.deps.log.error({ err: error, containerId: entry.id }, "could not purge a trash entry");
            }
        }

        if (purged > 0) {
            this.deps.log.info({ regions: due.length, purged }, "purged trash past its retention");
        }
        return purged;
    }

    /** How many containers went to the trash under this one. */
    private async contained(containerId: string): Promise<number> {
        const rows = await this.deps.db.execute<{ n: number }>(sql`
            with recursive subtree as (
                select id from ${containers} where id = ${containerId}
                -- union, not union all, so a cycle in parent_id ends the walk (review M3).
                union
                select c.id from ${containers} c join subtree on c.parent_id = subtree.id
            )
            select (count(*) - 1)::int as n from subtree
        `);
        return rows[0]?.n ?? 0;
    }

    /**
     * The titles from the highest readable ancestor down to a container, for the "where it was" column.
     *
     * A hint and never a route. An ancestor that has itself been purged is simply absent, so a short
     * path means the tree above it is gone rather than that it was near the top — which is why the
     * restore reads the parent chain itself instead of anything computed here.
     *
     * **Cut where the reader's sight stops**, exactly as a search hit's path is (`search/service.ts`).
     * Somebody who was given `view` on one folder and trashed a page inside it used to be shown the
     * titles of every private folder above the share, up to the owner's root (security review
     * 2026-09-17, L4). Permission is inherited downwards, so what a reader may see is a suffix of the
     * chain: the walk keeps the deepest run of readable ancestors and drops everything above it.
     */
    private async pathTo(userId: string, parentId: string | null): Promise<string[]> {
        if (parentId === null) {
            return [];
        }
        const rows = await this.deps.db.execute<{ id: string; title: string; depth: number }>(sql`
            with recursive chain as (
                select id, parent_id, title, 0 as depth from ${containers} where id = ${parentId}
                union all
                select c.id, c.parent_id, c.title, chain.depth + 1
                from ${containers} c join chain on c.id = chain.parent_id
                where chain.depth < 16
            )
            select id, title, depth from chain order by depth desc
        `);
        const readable = await this.deps.acl.filterReadable(
            userId,
            rows.map((row) => row.id)
        );
        let cut = rows.length;
        while (cut > 0 && readable.has(rows[cut - 1]!.id)) {
            cut -= 1;
        }
        return rows
            .slice(cut)
            .map((row) => row.title)
            .filter((title) => title.length > 0);
    }
}
