import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { Database, Queryable } from "../../db/index.js";
import { containers } from "../../db/schema.js";
import { badRequest } from "../../http/errors.js";
import type { Logger } from "../../logger.js";
import type { ContainerChangeEvent, ServiceAttachments } from "../service.js";

/**
 * Where container rows are destroyed for good: the region a purge may take, the region a mirror may
 * discard, and the one routine that destroys either (ADR 0103).
 *
 * A module of its own because it is the one destructive path in the platform, and keeping it in one
 * place is what makes it the one place to audit. `ContainerService.purgeSubtree` and
 * `ContainerService.discardChildren` keep the decisions — the ACL, the rescue, the logging — and
 * hand the rows to these.
 */

/** A row about to be destroyed, with the parent its "deleted" event names. */
export interface DoomedRow {
    id: string;
    parent_id: string | null;
}

/** What {@link destroyRows} needs of the service: the database, its attachments, and its event fan-out. */
interface DestroyContext {
    db: Database;
    log: Logger;
    attached: ServiceAttachments;
    emit: (event: ContainerChangeEvent) => void;
}

/**
 * The notifications a destroyed container takes with it (`notification.container_id` is `on delete
 * cascade`): found before the delete, inside its transaction, and announced to their recipients once
 * it has committed. `NotificationService` is the implementation; see its `about` and `announceGone`.
 */
export interface DoomedNotifications {
    about(tx: Queryable, containerIds: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>>;
    announceGone(byUser: ReadonlyMap<string, readonly string[]>): Promise<void>;
}

/**
 * How many levels {@link discardedRegion} descends before it refuses.
 *
 * A mirror's own subtree is shallow by construction — a message, its uploads, and nothing below that
 * — so this is not a limit anything legitimate approaches. It is here because the walk is a loop over
 * a frontier the database fills in, and a loop like that with no bound is one cycle away from never
 * returning.
 */
const maxDiscardDepth = 32;

/**
 * The region a purge of `containerId` takes (`doomed`), and the live rows found inside it that it
 * must not (`rescued`). See `ContainerService.purgeSubtree`.
 */
export async function purgeRegion(
    db: Database,
    containerId: string
): Promise<{ doomed: DoomedRow[]; rescued: DoomedRow[] }> {
    /*
     * **The walk stops at anything still alive**, which is the difference between deleting a
     * subtree and deleting whatever happens to be under one.
     *
     * A delete marks its whole subtree, so in the ordinary case there is nothing live in here and
     * this changes nothing. It is not the only case. Measured on the development instance while
     * this was being written: 29,937 **live** containers sitting under a trashed parent, 28,286 of
     * them under one trashed folder called "Tests" — reachable by id and findable by search, so
     * not "already gone" in any sense that would make deleting them free. A purge that walked
     * past them would have been a silent hard delete of live rows, on a timer, and its own log
     * line would have said "purged the trash".
     *
     * So a live descendant is **rescued** rather than deleted — lifted to the nearest surviving
     * ancestor, exactly as `DocumentProjection` rescues the children of a section it is about to
     * remove. Anything trashed *below* a rescued row goes up with it and becomes the top of its
     * own trashed region, which the sweep collects on its own clock.
     *
     * `depth = 0 or deleted_at is not null` is the whole of it: descend from the subject whatever
     * state it is in — an `immediate` delete's subject is alive by definition — and thereafter only
     * through rows that are in the trash.
     */
    const rows = await db.execute<{ id: string; parent_id: string | null; live: boolean }>(sql`
        with recursive subtree as (
            select id, parent_id, deleted_at, 0 as depth from ${containers} where id = ${containerId}
            union all
            select c.id, c.parent_id, c.deleted_at, subtree.depth + 1
            from ${containers} c
            join subtree on c.parent_id = subtree.id
            where subtree.depth = 0 or subtree.deleted_at is not null
        )
        select id, parent_id, (depth > 0 and deleted_at is null) as live from subtree
    `);

    const doomed = rows.filter((row) => !row.live);
    const rescued = rows.filter((row) => row.live);
    return { doomed, rescued };
}

/**
 * Every child of `parentId` whose type is one of `types`, with everything beneath it, whole — the
 * region `ContainerService.discardChildren` destroys. Refuses a region nested deeper than
 * {@link maxDiscardDepth}, having destroyed nothing.
 */
export async function discardedRegion(
    db: Database,
    log: Logger,
    parentId: string,
    types: string[]
): Promise<DoomedRow[]> {
    const seeds = await db
        .select({ id: containers.id, parentId: containers.parentId })
        .from(containers)
        .where(and(eq(containers.parentId, parentId), inArray(containers.type, types)));

    /*
     * **Descended one level at a time in the application, not with a recursive CTE.**
     *
     * Postgres estimates a recursive term at ten times its seed, and the seed here is every message
     * in the room — eight thousand of them on the instance this was written for. Against an
     * estimate like that the planner stops using the index on `parent_id` and sequentially scans
     * the container table once per level, which is a cliff rather than a slope: the identical
     * query is fast for a room with one message and slow only for the rooms this feature exists
     * for. A frontier bound as a single array (`sql.param`, not a spread) is costed for what it
     * actually is at each level.
     *
     * `deleted_at` is not consulted anywhere in the walk. A message the mirror soft-deleted when
     * it went upstream is still the mirror's, still a parent, and still going.
     */
    const doomed = seeds.map((row) => ({ id: row.id, parent_id: row.parentId }));
    let frontier = seeds.map((row) => row.id);
    for (let depth = 0; depth < maxDiscardDepth && frontier.length > 0; depth += 1) {
        const below = await db
            .select({ id: containers.id, parentId: containers.parentId })
            .from(containers)
            .where(sql`${containers.parentId} = any(${sql.param(frontier)})`);
        doomed.push(...below.map((row) => ({ id: row.id, parent_id: row.parentId })));
        frontier = below.map((row) => row.id);
    }
    if (frontier.length > 0) {
        log.error({ parentId, types }, "refusing to discard: the children are nested deeper than the walk goes");
        throw badRequest("Those children are nested too deeply to discard");
    }
    return doomed;
}

/**
 * Destroys rows, with the links that point at them — **the only place a container row is
 * destroyed**, which is what ADR 0103's promise rests on.
 *
 * Its callers decide *which* rows; the difference between them is entirely in that choice, and
 * none of it belongs here. `purgeSubtree` descends only through the trash and rescues what
 * is alive underneath; `discardChildren` takes a mirror's own children whole. Both then
 * need the same five things done in the same order — the links collected, the tree documents told,
 * the blobs dereferenced, the tombstones written inside the delete's own transaction, and the
 * events emitted afterwards — and a second copy of that list is a second chance to leave one out.
 */
export async function destroyRows(context: DestroyContext, doomed: DoomedRow[]): Promise<number> {
    const { db, attached } = context;
    if (doomed.length === 0) {
        return 0;
    }

    // The links that point at what is going. `link_target_id` is `on delete cascade`, so these
    // would be deleted by the database whether or not they were named here — collecting them is
    // what lets them be detached from **their** documents and announced to their own owners.
    const doomedIds = doomed.map((row) => row.id);
    const links = await db
        .select({ id: containers.id, parentId: containers.parentId })
        .from(containers)
        .where(and(inArray(containers.linkTargetId, doomedIds), notInArray(containers.id, doomedIds)));

    const ids = [...doomedIds, ...links.map((link) => link.id)];
    await attached.tree?.forgetMany(ids);
    const notified = await db.transaction(async (tx) => {
        await attached.dereferenceBlobs?.(tx, ids);
        // Asked here and not after: the delete below cascades to them, and a person whose centre
        // lists one is owed a frame saying it went.
        const about = await attached.notifications?.about(tx, ids);
        // The tombstones are the `container_removed` trigger's, in this same transaction (ADR 0103,
        // `drizzle/0011_every_hard_delete_leaves_a_tombstone.sql`): a copy that has read the
        // removals up to `rev` has been told about every container that has ever gone.
        await tx.delete(containers).where(inArray(containers.id, ids));
        return about;
    });

    if (notified && notified.size > 0) {
        // Committed: a failure to tell is logged, never a failure of the destroy.
        await attached.notifications?.announceGone(notified).catch((error: unknown) => {
            context.log.error({ err: error }, "could not announce the notifications a delete took with it");
        });
    }
    for (const row of doomed) {
        context.emit({ containerId: row.id, parentId: row.parent_id, change: "deleted" });
    }
    for (const link of links) {
        context.emit({ containerId: link.id, parentId: link.parentId, change: "deleted" });
    }
    return ids.length;
}
