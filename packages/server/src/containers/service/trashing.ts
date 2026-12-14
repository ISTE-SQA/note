import { sql, type SQL } from "drizzle-orm";
import type { Database } from "../../db/index.js";
import { aclGrants, containers } from "../../db/schema.js";
import type { Logger } from "../../logger.js";
import type { ContainerChangeEvent } from "../service.js";

/**
 * The SQL half of a soft delete and of a restore, and the **collateral** each one has to announce
 * (2026-12-14). Shared by `ContainerService.remove`/`restore` (a REST call) and
 * `TreeService.reconcile` (a peer's trash or restore, mirrored out of a tree document), which used to
 * carry a copy each.
 *
 * ### What "collateral" is, and why it is not the whole subtree
 *
 * Trashing a folder marks every row under it, and the links elsewhere that point into it. Open views
 * learn about a change only from what the server pushes (ADR 0103, ADR 0135), and the subject's own
 * event reaches only the readers of the subject. Two kinds of reader hold a row that went with it and
 * cannot be told by that event:
 *
 * - **A link outside the subtree** — in another folder, in Favourites, in Drafts, possibly another
 *   account's tree. Its readers read the link's parent, not the target's, so the link stayed live on
 *   every other screen, a row that opened nothing.
 * - **A row carrying its own grant** — the entry point of somebody who was shared a descendant and
 *   cannot read the subject at all. Nothing ever told them it was gone (or back).
 *
 * Everything else under the subject is forgotten (or listed again) with the subject by any client
 * that holds it, so it gets no event: a folder of ten thousand rows is one event plus its links and
 * grants, not ten thousand. A link *inside* the subtree is such a descendant too.
 */

/**
 * How many collateral events one trash or restore announces at most. A link or a grant is a thing a
 * person made one at a time, so this is not approached by anything ordinary; past it the rest are
 * logged and left to the next catch-up, rather than becoming an event storm on every socket.
 */
const collateralLimit = 500;

/**
 * A row a trash or restore wrote that a reader of the subject alone would not hear about. A type
 * alias rather than an interface because `execute` wants a row type with an index signature.
 */
// oxlint-disable-next-line typescript/consistent-type-definitions
type CollateralRow = { id: string; parent_id: string | null };

/**
 * Soft-deletes the subtree of `containerId` and every link pointing into it, stamping `deletedAt` on
 * rows not already in the trash — a child trashed earlier keeps its own, earlier stamp, which is what
 * lets a later restore of the parent leave it where it is (ADR 0123). Resolves to the `deleted`
 * events for the collateral (see the module comment); the subject's own event is the caller's.
 */
export async function trashSubtree(
    db: Database,
    log: Logger,
    containerId: string,
    deletedAt: Date
): Promise<ContainerChangeEvent[]> {
    // Cast rather than bound as a Date: a raw `sql` template has no column type to infer from, and
    // the driver will not serialise a bare Date.
    const rows = await db.execute<CollateralRow>(sql`
        with recursive subtree as (
            select id from ${containers} where id = ${containerId}
            -- union, not union all, so a cycle in parent_id ends the walk (review M3); no depth cap,
            -- which would leave a deep subtree half in the trash.
            union
            select c.id from ${containers} c join subtree on c.parent_id = subtree.id
        ),
        marked as (
            update ${containers} set deleted_at = ${deletedAt.toISOString()}::timestamptz, updated_at = now()
            where id in (
                select id from subtree
                -- The links that point into what is being deleted go with it. A link is a second name
                -- for something, and a second name for something in the trash is a row that opens
                -- nothing. They are ordinary rows in the trash themselves, restored with it.
                union select id from ${containers} where link_target_id in (select id from subtree)
            ) and deleted_at is null
            returning id, parent_id, link_target_id
        )
        ${collateralOf(containerId, sql`subtree`)}
    `);
    return collateralEvents(log, containerId, rows, "deleted");
}

/**
 * Takes the subtree of `containerId` out of the trash, with the links pointing into it: only the rows
 * carrying exactly `stamp` — the ones *this* delete reached (ADR 0123). `"own"` reads the stamp off
 * the subject's row in the same statement, for a caller that knows a restore happened but not which
 * delete it undoes (the tree reconciler), without a round trip through a millisecond `Date`. Clears
 * `deleted_by` on what it restores: a live row is nobody's trash entry. Resolves to the `restored`
 * events for the collateral; the subject's is the caller's.
 */
export async function restoreSubtree(
    db: Database,
    log: Logger,
    containerId: string,
    stamp: Date | "own"
): Promise<ContainerChangeEvent[]> {
    const reached =
        stamp === "own"
            ? sql`deleted_at = (select deleted_at from ${containers} where id = ${containerId})`
            : sql`deleted_at = ${stamp.toISOString()}::timestamptz`;
    const rows = await db.execute<CollateralRow>(sql`
        with recursive subtree as (
            select id, deleted_at from ${containers} where id = ${containerId}
            -- union, as in trashSubtree: a row met twice is the same (id, deleted_at) pair.
            union
            select c.id, c.deleted_at from ${containers} c join subtree on c.parent_id = subtree.id
        ),
        restoring as (
            select id from subtree where ${reached}
        ),
        marked as (
            update ${containers} set deleted_at = null, deleted_by = null, updated_at = now()
            where id in (
                select id from restoring
                union select id from ${containers} where link_target_id in (select id from restoring)
            ) and deleted_at is not null
            returning id, parent_id, link_target_id
        )
        ${collateralOf(containerId, sql`restoring`)}
    `);
    return collateralEvents(log, containerId, rows, "restored");
}

/**
 * The tail both statements share: of the rows `marked` wrote, the links from outside `region` and the
 * rows carrying a grant of their own — never the subject — capped one past {@link collateralLimit}
 * so the caller can tell it was reached.
 */
function collateralOf(containerId: string, region: SQL): SQL {
    return sql`
        select m.id, m.parent_id from marked m
        where m.id <> ${containerId}
          and (
              (m.link_target_id is not null and m.id not in (select id from ${region}))
              or exists (select 1 from ${aclGrants} g where g.container_id = m.id)
          )
        limit ${collateralLimit + 1}
    `;
}

/** The collateral rows as change events, capped at {@link collateralLimit} with a warning past it. */
function collateralEvents(
    log: Logger,
    containerId: string,
    rows: readonly CollateralRow[],
    change: "deleted" | "restored"
): ContainerChangeEvent[] {
    if (rows.length > collateralLimit) {
        log.warn(
            { containerId, change, limit: collateralLimit },
            "a trash or restore reached more links and grants than are announced one by one; the rest wait for a catch-up"
        );
    }
    // Collateral, so a workflow trigger hears the subject's action once and not once per link or grant.
    return rows.slice(0, collateralLimit).map((row) => ({
        containerId: row.id,
        parentId: row.parent_id,
        change,
        incidental: "collateral"
    }));
}
