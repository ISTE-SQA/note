import type { Container, PermissionLevel } from "@note/protocol";
import { and, count, inArray, isNull } from "drizzle-orm";
import type { Database } from "../../db/index.js";
import { containers, type ContainerRow } from "../../db/schema.js";

/**
 * A container row as the wire carries it: the DTO, the `hasChildren` it answers truthfully, and the
 * one conversion the other way, from a wire instant to a column.
 *
 * A module of its own because three services build these DTOs — the container service, the trash and
 * the change feed (ADR 0103) — and none of them should need the others to do it.
 */

/**
 * Which of these parents have a live child — the `hasChildren` every DTO carries.
 *
 * A free function rather than a method because the change feed builds DTOs too (ADR 0103) and a
 * second implementation of this would drift from the sidebar's expander in a way nothing would catch:
 * a container that claims no children and has some draws no chevron, and the only symptom is a folder
 * nobody can open.
 */
export async function childCounts(db: Database, parentIds: readonly string[]): Promise<Map<string, boolean>> {
    const result = new Map<string, boolean>();
    if (parentIds.length === 0) {
        return result;
    }
    const rows = await db
        .select({ parentId: containers.parentId, total: count() })
        .from(containers)
        .where(and(inArray(containers.parentId, [...parentIds]), isNull(containers.deletedAt)))
        .groupBy(containers.parentId);

    for (const row of rows) {
        if (row.parentId) {
            result.set(row.parentId, row.total > 0);
        }
    }
    return result;
}

/**
 * A container row as the wire's `Container`, with the caller's permission and whether it has children.
 *
 * `rev` goes out when the row carries one, so a reader can keep the newer of two copies that reach it
 * out of order (`containerSchema.rev`). A row built without it — the change feed's raw rows do not
 * read it into the row — answers without, which a reader takes as "cannot say".
 */
export function toDto(row: ContainerRow, permission: PermissionLevel, hasChildren = false): Container {
    return {
        id: row.id,
        type: row.type,
        pluginId: row.pluginId,
        parentId: row.parentId,
        sortKey: row.sortKey,
        title: row.title,
        icon: row.icon,
        color: (row.color as Container["color"]) ?? null,
        ownerId: row.ownerId,
        config: (row.config as Record<string, unknown> | null) ?? null,
        linkTo: row.linkTargetId,
        hasChildren,
        permission,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        sourceCreatedAt: row.sourceCreatedAt?.toISOString() ?? null,
        sourceUpdatedAt: row.sourceUpdatedAt?.toISOString() ?? null,
        deletedAt: row.deletedAt?.toISOString() ?? null,
        ...revOf(row)
    };
}

/**
 * The row's `rev` as the DTO's, or nothing. A `bigint` column read in number mode is a number; one read
 * through a raw query is the driver's string, and either is accepted rather than trusted to be one.
 */
function revOf(row: ContainerRow): { rev?: number } {
    const raw: unknown = row.rev;
    if (raw === undefined || raw === null) {
        return {};
    }
    const rev = Number(raw);
    return Number.isSafeInteger(rev) && rev >= 0 ? { rev } : {};
}

/**
 * An ISO instant from the wire as a `Date`, and null for null.
 *
 * The schema has already refused anything that is not an instant, so this is a conversion and not a
 * check — drizzle wants a `Date` for a `timestamptz` and a string would go out as an untyped bind.
 */
export function asInstant(value: string | null | undefined): Date | null {
    return value === null || value === undefined ? null : new Date(value);
}
