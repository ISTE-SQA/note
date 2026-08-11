import { permissionAtLeast, permissionLevels, type PermissionLevel } from "@note/protocol";
import { and, eq, inArray, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Database } from "../db/index.js";
import { aclGrants, containers } from "../db/schema.js";
import { forbidden, notFound } from "../http/errors.js";

/**
 * Access control (Note.md §3.5). Everything that reads or writes a container goes through
 * {@link AclService.require} — REST handlers, WebSocket subscribes, and later search results and
 * blob presigning. One guard, one place to audit, one place to get it wrong.
 *
 * The effective permission for a user on a container is the strongest of:
 *
 * - `admin`, if they own the container or any ancestor in its inheritance chain;
 * - the strongest grant naming them on the container or on any ancestor in that chain.
 *
 * The chain stops at the first container with `inheritAcl = false`, inclusive: a break means "my own
 * grants are the whole story from here down".
 *
 * Deliberately **not** included: platform administrators. `role = "admin"` governs accounts, plugins
 * and invitations — not other people's content. An administrator who needs to read a container has to
 * be granted it like anyone else, and that grant is visible in the sharing dialog.
 */
export class AclService {
    constructor(private readonly db: Database) {}

    /**
     * The user's effective permission, or undefined if they have none. A soft-deleted container
     * resolves normally: the trash is still readable by whoever could read the container.
     */
    async resolve(userId: string, containerId: string): Promise<PermissionLevel | undefined> {
        const rows = await this.db.execute<{ owns: boolean | null; level: number | null }>(sql`
            with recursive chain as (
                select c.id, c.parent_id, c.owner_id, c.inherit_acl
                from ${containers} c
                where c.id = ${containerId}
                union all
                select parent.id, parent.parent_id, parent.owner_id, parent.inherit_acl
                from ${containers} parent
                join chain on parent.id = chain.parent_id
                -- Climb only while the child still inherits; the breaking container itself is included
                -- by the row that produced it, its ancestors are not.
                where chain.inherit_acl
            )
            select
                bool_or(chain.owner_id = ${userId}) as owns,
                max(
                    case g.level
                        when 'admin' then 4
                        when 'edit' then 3
                        when 'comment' then 2
                        when 'view' then 1
                        else 0
                    end
                ) as level
            from chain
            left join ${aclGrants} g
                on g.container_id = chain.id
                and g.subject_type = 'user'
                and g.subject_id = ${userId}
        `);

        const row = rows[0];
        if (!row) {
            return undefined;
        }
        if (row.owns) {
            return "admin";
        }
        return levelFromRank(row.level);
    }

    /**
     * Derives children's permissions from their parent's, which the caller has already resolved.
     * Equivalent to running the full walk per child, but one query instead of N: the recursive
     * definition means a child that inherits simply gets the parent's effective level.
     */
    async resolveChildren(
        userId: string,
        parentPermission: PermissionLevel,
        childIds: readonly string[]
    ): Promise<Map<string, PermissionLevel>> {
        const result = new Map<string, PermissionLevel>();
        if (childIds.length === 0) {
            return result;
        }

        const rows = await this.db
            .select({
                id: containers.id,
                inheritAcl: containers.inheritAcl,
                owns: sql<boolean>`(${containers.ownerId} = ${userId})`,
                level: sql<number | null>`max(${grantRank})`
            })
            .from(containers)
            .leftJoin(
                aclGrants,
                and(
                    eq(aclGrants.containerId, containers.id),
                    eq(aclGrants.subjectType, "user"),
                    eq(aclGrants.subjectId, userId)
                )
            )
            .where(inArray(containers.id, [...childIds]))
            .groupBy(containers.id, containers.inheritAcl, containers.ownerId);

        for (const row of rows) {
            const candidates: (PermissionLevel | undefined)[] = [
                row.owns ? "admin" : undefined,
                levelFromRank(row.level),
                row.inheritAcl ? parentPermission : undefined
            ];
            const strongest = candidates.reduce<PermissionLevel | undefined>(
                (best, candidate) => (candidate && !permissionAtLeast(best, candidate) ? candidate : best),
                undefined
            );
            if (strongest) {
                result.set(row.id, strongest);
            }
        }
        return result;
    }

    /**
     * The guard. Throws 404 for a container the user cannot even see — never 403, because "you may
     * not read this" and "this does not exist" must be indistinguishable to someone probing for ids.
     * 403 is reserved for the case where they can see it but not do the thing.
     */
    async require(userId: string, containerId: string, level: PermissionLevel): Promise<PermissionLevel> {
        const effective = await this.resolve(userId, containerId);
        if (!effective) {
            throw notFound("No such container");
        }
        if (!permissionAtLeast(effective, level)) {
            throw forbidden(`This requires ${level} permission`);
        }
        return effective;
    }

    // --- grant management -------------------------------------------------------------------------

    async listGrants(containerId: string) {
        return this.db.select().from(aclGrants).where(eq(aclGrants.containerId, containerId));
    }

    /** Grants that reach this container through its ancestors, for the sharing dialog to display. */
    async listInheritedGrants(containerId: string) {
        return this.db.execute<{
            id: string;
            container_id: string;
            subject_type: "user" | "group";
            subject_id: string;
            level: PermissionLevel;
            created_at: Date;
        }>(sql`
            with recursive chain as (
                select c.id, c.parent_id, c.inherit_acl, true as is_self
                from ${containers} c
                where c.id = ${containerId}
                union all
                select parent.id, parent.parent_id, parent.inherit_acl, false as is_self
                from ${containers} parent
                join chain on parent.id = chain.parent_id
                where chain.inherit_acl
            )
            select g.*
            from chain
            join ${aclGrants} g on g.container_id = chain.id
            where not chain.is_self
        `);
    }

    async setInherit(containerId: string, inherit: boolean): Promise<void> {
        await this.db
            .update(containers)
            .set({ inheritAcl: inherit, updatedAt: new Date() })
            .where(eq(containers.id, containerId));
    }

    /**
     * Replaces the container's own grants wholesale. Partial updates would need a diffing protocol on
     * the client and would race two people editing the same sharing dialog; replacing is honest about
     * what the UI actually does.
     */
    async replaceGrants(
        containerId: string,
        actorId: string,
        grants: readonly { subjectType: "user" | "group"; subjectId: string; level: PermissionLevel }[]
    ): Promise<void> {
        await this.db.transaction(async (tx) => {
            await tx.delete(aclGrants).where(eq(aclGrants.containerId, containerId));
            if (grants.length > 0) {
                await tx.insert(aclGrants).values(
                    grants.map((grant) => ({
                        id: uuidv7(),
                        containerId,
                        subjectType: grant.subjectType,
                        subjectId: grant.subjectId,
                        level: grant.level,
                        createdBy: actorId
                    }))
                );
            }
        });
    }

    /** Every user who has any grant on this container, used to decide who to notify of a change. */
    async subjectsWithAccess(containerId: string): Promise<string[]> {
        const rows = await this.db
            .select({ subjectId: aclGrants.subjectId })
            .from(aclGrants)
            .where(and(eq(aclGrants.containerId, containerId), eq(aclGrants.subjectType, "user")));
        return rows.map((row) => row.subjectId);
    }

    /** Filters a list of container ids down to those the user may read. Used by search and by the tree. */
    async filterReadable(userId: string, containerIds: readonly string[]): Promise<Set<string>> {
        const readable = new Set<string>();
        if (containerIds.length === 0) {
            return readable;
        }
        const existing = await this.db
            .select({ id: containers.id })
            .from(containers)
            .where(inArray(containers.id, [...containerIds]));

        // Resolved one at a time on purpose: this runs on result sets of at most a page, and the
        // alternative — a lateral recursive join — is far harder to convince yourself is correct.
        for (const row of existing) {
            if (await this.resolve(userId, row.id)) {
                readable.add(row.id);
            }
        }
        return readable;
    }
}

/**
 * Permission levels compared as integers. Postgres orders enum values by declaration, so `max(level)`
 * would work — but only for as long as nobody inserts a value in the middle of the enum, and that is
 * not a trap worth leaving lying around.
 */
const grantRank = sql`
    case ${aclGrants.level}
        when 'admin' then 4
        when 'edit' then 3
        when 'comment' then 2
        when 'view' then 1
        else 0
    end
`;

function levelFromRank(rank: number | null): PermissionLevel | undefined {
    if (rank === null || rank <= 0) {
        return undefined;
    }
    return permissionLevels[Math.min(rank, permissionLevels.length) - 1];
}
