import { isNotNull, sql } from "drizzle-orm";
import { loadConfig } from "../config.js";
import { BlobService } from "../blobs/service.js";
import { BlobStorage } from "../blobs/storage.js";
import { AclService } from "../containers/acl.js";
import { ContainerTypeRegistry } from "../containers/registry.js";
import { SecretStore } from "../containers/secrets.js";
import { ContainerService } from "../containers/service.js";
import { TreeService } from "../containers/tree.js";
import { CrdtService } from "../crdt/service.js";
import { createDatabase } from "../db/index.js";
import { containers } from "../db/schema.js";
import { BullJobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";

/**
 * Empties the trash of everything past its retention, **now**, with somebody watching.
 *
 * The server sweeps on its own (`TrashService.collect`, hourly, fifty entries at a time), so this is
 * not how the trash is normally emptied. It exists for the one run that is different from every run
 * after it: the **first** one, on an instance that has had a soft delete and no sweep. The development
 * instance had roughly 18,500 containers behind `deleted_at` when the trash was built (ADR 0123), all
 * of them long past any retention window, and at fifty an hour the background sweep would have taken
 * a fortnight to reach the end of them.
 *
 * More to the point: that first run is where a mistake in any of the four things a purge has to get
 * right — the blob dereference, the subtree walk, the tree-document detach, the link cascade — shows
 * up. It should show up while a person is looking at it, on a count they agreed to, rather than at
 * three in the morning in a job nobody reads the logs of.
 *
 *     npm run -w @note/server purge-trash               # count what is due, change nothing
 *     npm run -w @note/server purge-trash --yes         # purge it
 *     npm run -w @note/server purge-trash --yes --all   # ignore the retention window: everything
 *
 * `--all` is for exactly one situation, and it is the one above: an instance whose trash predates the
 * idea of a retention window, where "seven days old" is true of every row and asking the question is
 * a formality. On any instance that has been sweeping, it means "delete what people trashed this
 * afternoon" and there is no reason to want it.
 *
 * **It emits to nobody and publishes to nobody.** Like `reproject`, this runs outside the server
 * process: `ContainerService.emit` notifies listeners in *this* process, and the tree-document detach
 * is written and persisted but not pushed to open sockets. A browser that is open while this runs
 * sees the change on its next read of that level, or a reload.
 */

/** A console, in the shape the services want. See `reindex.ts`, where this shape is explained. */
const logger = {
    level: "info",
    silent: () => undefined,
    trace: () => undefined,
    debug: () => undefined,
    info: (...args: unknown[]) => console.log(...args.map(readable)),
    warn: (...args: unknown[]) => console.warn(...args.map(readable)),
    error: (...args: unknown[]) => console.error(...args.map(readable)),
    fatal: (...args: unknown[]) => console.error(...args.map(readable)),
    child: () => logger
} as unknown as Logger;

function readable(value: unknown): unknown {
    return typeof value === "object" && value !== null ? JSON.stringify(value) : value;
}

/**
 * How many trashed **regions** are due — the same predicate `TrashService.collect` sweeps by, so the
 * number printed here is the number that will actually be purged.
 *
 * A region is a trashed container whose parent is null, alive, or gone. Not `deleted_by is not null`:
 * that says whose listing a row belongs in, and everything deleted before that column existed —
 * 21,053 containers on the development instance, none of them with a subject — belongs in nobody's.
 */
function due_regions(cutoff: Date) {
    return sql`
        select count(*)::int as n
        from ${containers} c
        left join ${containers} p on p.id = c.parent_id
        where c.deleted_at is not null
          and c.deleted_at < ${cutoff.toISOString()}::timestamptz
          and (c.parent_id is null or p.id is null or p.deleted_at is null)
    `;
}

async function main(): Promise<void> {
    const go = process.argv.includes("--yes");
    const all = process.argv.includes("--all");
    const config = loadConfig();
    const { db, close } = createDatabase(config);
    const jobs = await BullJobs.connect(config, logger);

    try {
        const cutoff = all ? new Date() : new Date(Date.now() - config.TRASH_RETENTION_DAYS * 86_400_000);

        const [trashed] = await db
            .select({ n: sql<number>`count(*)::int` })
            .from(containers)
            .where(isNotNull(containers.deletedAt));
        const [due] = await db.execute<{ n: number }>(due_regions(cutoff));

        const regions = due?.n ?? 0;
        console.log(`trashed containers in this instance: ${trashed?.n ?? 0}`);
        console.log(
            all
                ? `due now (--all, the whole trash):    ${regions} regions`
                : `due now (older than ${config.TRASH_RETENTION_DAYS} days): ${regions} regions`
        );

        if (!go) {
            console.log("\nnothing was changed. Re-run with --yes to purge.");
            return;
        }
        if (regions === 0) {
            return;
        }

        // The same graph `reproject` builds, plus the two things a purge needs that a projection does
        // not: the tree service, whose documents have to forget what is being deleted, and the blob
        // dereference, without which every attachment's refcount is left where it was and its bytes
        // are billed forever.
        const crdt = new CrdtService(db, logger);
        const containerTypes = new ContainerTypeRegistry(db, logger);
        const acl = new AclService(db, containerTypes, logger);
        const storage = new BlobStorage(config, logger);
        const blobs = new BlobService(db, storage, acl, jobs, config, logger);
        const containerService = new ContainerService(db, acl, containerTypes, logger, new SecretStore(db, config));
        const tree = new TreeService({
            db,
            crdt,
            types: containerTypes,
            log: logger,
            // Nothing is listening: this process holds no sockets. The detach is written into the
            // document and persisted; a peer sees it on its next read.
            publish: () => undefined
        });
        containerService.attachTree(tree);
        containerService.attachBlobDereference((tx, ids) => blobs.dereferenceContainers(tx, ids));
        let purged = 0;
        let done = 0;
        for (;;) {
            const batch = await db.execute<{ id: string }>(sql`
                select c.id
                from ${containers} c
                left join ${containers} p on p.id = c.parent_id
                where c.deleted_at is not null
                  and c.deleted_at < ${cutoff.toISOString()}::timestamptz
                  and (c.parent_id is null or p.id is null or p.deleted_at is null)
                order by c.deleted_at asc
                limit 50
            `);
            if (batch.length === 0) {
                break;
            }
            for (const entry of batch) {
                try {
                    purged += await containerService.purgeSubtree(entry.id);
                } catch (error) {
                    console.error(`could not purge ${entry.id}:`, error);
                    // Taken out of the trash rather than skipped in memory: a row this cannot delete
                    // would otherwise be selected again forever and the loop would never end. It stays
                    // in the tree, visible, which is the state somebody can act on.
                    await db.execute(sql`update ${containers} set deleted_at = null where id = ${entry.id}`);
                }
                done += 1;
            }
            console.log(`  ${done}/${regions} regions, ${purged} containers`);
        }
        console.log(`\npurged ${purged} containers from ${done} trashed regions.`);
    } finally {
        await jobs.close();
        await close();
    }
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
