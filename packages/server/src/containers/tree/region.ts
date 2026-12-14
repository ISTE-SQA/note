import { sql } from "drizzle-orm";
import type { Queryable } from "../../db/index.js";
import { containers } from "../../db/schema.js";

/** A container's structural columns, as the tree mirror (`TreeService`) wants to see them. */
export interface RegionRow {
    id: string;
    type: string;
    parentId: string | null;
    sortKey: string;
    deletedAt: Date | null;
    /** Whether this is a link to something in the trash — collateral of that delete, like a child. */
    targetTrashed: boolean;
}

/**
 * The containers one root governs: itself, and every descendant — the rows one tree document is
 * mirrored into.
 */
export async function readRegion(db: Queryable, docId: string): Promise<RegionRow[]> {
    const rows = await db.execute<{
        id: string;
        type: string;
        parent_id: string | null;
        sort_key: string;
        // A raw `execute` hands back whatever the driver made of the column, which for a
        // timestamptz is a `Date` on one path and the string on another. Normalised below rather
        // than trusted, because the difference only shows up in a branch that is rarely taken.
        deleted_at: Date | string | null;
        target_trashed: boolean;
    }>(sql`
        with recursive region as (
            select c.id, c.type, c.parent_id, c.sort_key, c.deleted_at, c.link_target_id
            from ${containers} c
            where c.id = ${docId}
            -- union, not union all: a row met twice is a cycle in the columns, and the
            -- walk ends there instead of going round it for ever (14 December review, M3).
            union
            select c.id, c.type, c.parent_id, c.sort_key, c.deleted_at, c.link_target_id
            from ${containers} c
            join region on c.parent_id = region.id
        )
        select region.id, region.type, region.parent_id, region.sort_key, region.deleted_at,
            coalesce(target.deleted_at is not null, false) as target_trashed
        from region
        left join ${containers} target on target.id = region.link_target_id
    `);
    return rows.map((row) => ({
        id: row.id,
        type: row.type,
        parentId: row.parent_id,
        sortKey: row.sort_key,
        deletedAt: row.deleted_at === null ? null : new Date(row.deleted_at),
        targetTrashed: row.target_trashed
    }));
}

/** A region's rows under their parents, siblings in sort-key order (id breaking ties), the root's own row left out. */
export function childrenByParent(rows: RegionRow[], docId: string): Map<string, RegionRow[]> {
    const byParent = new Map<string, RegionRow[]>();
    for (const row of rows) {
        if (row.id === docId || row.parentId === null) {
            continue;
        }
        const siblings = byParent.get(row.parentId) ?? [];
        siblings.push(row);
        byParent.set(row.parentId, siblings);
    }
    for (const siblings of byParent.values()) {
        siblings.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.id < b.id ? -1 : 1));
    }
    return byParent;
}
