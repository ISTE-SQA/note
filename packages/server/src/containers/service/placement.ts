import { appendAfter, between } from "@note/container-model";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Database, Queryable, Transaction } from "../../db/index.js";
import { containers } from "../../db/schema.js";
import { badRequest } from "../../http/errors.js";

/**
 * Where a row sits when the columns decide: its sort key among its siblings, the refusal of a move
 * into its own subtree, and the `root_id` a subtree takes when it moves to another root.
 *
 * A module of its own because it is the column half of placement — the tree document (ADR 0003)
 * decides whenever one is attached, and these are what a create and a move fall back to, or still
 * write, beside it.
 */

/** Refuses a move whose new parent is the container itself or one of its descendants. */
export async function assertNotInOwnSubtree(tx: Transaction, containerId: string, parentId: string): Promise<void> {
    const ancestry = await tx.execute<{ id: string }>(sql`
        with recursive chain as (
            select id, parent_id from ${containers} where id = ${parentId}
            union all
            select c.id, c.parent_id from ${containers} c join chain on c.id = chain.parent_id
        )
        select id from chain where id = ${containerId}
    `);
    if (ancestry.length > 0) {
        throw badRequest("A container cannot be moved into its own subtree");
    }
}

/** Sets `root_id` on a container and every row beneath it. */
export async function rerootSubtree(tx: Transaction, containerId: string, rootId: string): Promise<void> {
    await tx.execute(sql`
        with recursive subtree as (
            select id from ${containers} where id = ${containerId}
            union all
            select c.id from ${containers} c join subtree on c.parent_id = subtree.id
        )
        update ${containers} set root_id = ${rootId}
        where id in (select id from subtree)
    `);
}

/** The sort key that puts a new row after the last of a parent's children, as the columns order them. */
export async function appendKey(db: Database, parentId: string): Promise<string> {
    const [last] = await db
        .select({ sortKey: containers.sortKey })
        .from(containers)
        .where(eq(containers.parentId, parentId))
        .orderBy(sql`${containers.sortKey} desc`)
        .limit(1);
    return appendAfter(last?.sortKey ?? null);
}

/** The fractional key for dropping a container at `index` among a parent's children. */
export async function positionKey(
    tx: Queryable,
    parentId: string,
    index: number | undefined,
    excludeId: string
): Promise<string> {
    if (index === undefined) {
        const [last] = await tx
            .select({ sortKey: containers.sortKey })
            .from(containers)
            .where(and(eq(containers.parentId, parentId), sql`${containers.id} <> ${excludeId}`))
            .orderBy(sql`${containers.sortKey} desc`)
            .limit(1);
        return appendAfter(last?.sortKey ?? null);
    }

    const siblings = await tx
        .select({ id: containers.id, sortKey: containers.sortKey })
        .from(containers)
        .where(and(eq(containers.parentId, parentId), sql`${containers.id} <> ${excludeId}`))
        .orderBy(asc(containers.sortKey), asc(containers.id));

    const before = index > 0 ? (siblings[index - 1]?.sortKey ?? null) : null;
    const after = siblings[index]?.sortKey ?? null;
    return between(before, after);
}
