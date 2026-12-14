import { permissionAtLeast, permissionLevels, type PermissionLevel } from "@note/protocol";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Actor, ServicePrincipal } from "../auth/principal.js";
import type { Database, Queryable } from "../db/index.js";
import { aclGrants, containers } from "../db/schema.js";
import { absentIfNotFound, forbidden, notFound } from "../http/errors.js";
import type { Logger } from "../logger.js";
import type { ContainerTypeRegistry } from "./registry.js";

/**
 * How far a walk over the containment tree will follow parents or children before deciding the tree
 * is broken.
 *
 * The real ones are single digits — the deepest account on the development instance is seven. This is
 * not a limit on how deep anybody may nest; it is the thing that stops a corrupt parent chain turning
 * one request into an endless one. Shared with the copy's descent (`changes.ts`), because a bound one
 * direction respects and the other does not is a bound nobody could reason about.
 */
export const maxTreeDepth = 64;

/** The top of {@link grantRank}'s ladder, and therefore the point past which climbing is pointless. */
const adminRank = 3;

/**
 * Access control. Everything that reads or writes a container goes through
 * {@link AclService.require} — REST handlers, WebSocket subscribes, and later search results and
 * blob presigning — or, when the caller may also be a plugin service, through
 * {@link AclService.requireActor}, which is that same guard plus the service rule and nothing else.
 * One guard, one place to audit, one place to get it wrong.
 *
 * The effective permission for a user on a container is the strongest of:
 *
 * - `admin`, if they own the container or any ancestor;
 * - the strongest grant naming them on the container or on any ancestor.
 *
 * **Inheritance does not break** (ADR 0112). A grant reaches everything under the container it is
 * attached to, all the way down, and the walk below climbs to the root every time. Something that
 * should not be shared is not put in a shared folder — that is the whole of the model, and the tree
 * is therefore the honest picture of who sees what.
 *
 * Deliberately **not** included: platform administrators. `role = "admin"` governs accounts, plugins
 * and invitations — not other people's content. An administrator who needs to read a container has to
 * be granted it like anyone else, and that grant is visible in the sharing dialog.
 */
export class AclService {
    constructor(
        private readonly db: Database,
        /**
         * Consulted for one question only: whether two container types name each other explicitly,
         * which is what lets a plugin service reach an agreed-upon child of its own container (see
         * {@link resolveService}). Optional so that every test constructing an ACL service without one
         * keeps the *narrower* rule.
         */
        private readonly types?: ContainerTypeRegistry,
        /**
         * Used for exactly one thing: the service-access audit line in {@link requireService}. A user's
         * reads are not logged — there are thousands of them and the ACL is what makes them safe — but
         * a service principal has no ACL between it and every container of its declared types across
         * every account, so the record of what it actually touched is the only account anybody
         * can give afterwards. Optional so a test can construct the guard without one.
         */
        private readonly log?: Logger
    ) {}

    /**
     * The user's effective permission, or undefined if they have none. A soft-deleted container
     * resolves normally: the trash is still readable by whoever could read the container.
     */
    async resolve(userId: string, containerId: string): Promise<PermissionLevel | undefined> {
        const rows = await this.db.execute<{ owns: boolean | null; level: number | null }>(sql`
            with recursive chain as (
                select c.id, c.parent_id, c.owner_id, 1 as depth
                from ${containers} c
                where c.id = ${containerId}
                union all
                select parent.id, parent.parent_id, parent.owner_id, chain.depth + 1
                from ${containers} parent
                join chain on parent.id = chain.parent_id
                where chain.depth < ${maxTreeDepth}
            )
            select
                bool_or(chain.owner_id = ${userId}) as owns,
                max(
                    case g.level
                        when 'admin' then 3
                        when 'edit' then 2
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
     * Every top-level container this user can see, and how strongly — the sidebar's whole top level,
     * in one query.
     *
     * This exists because the obvious reading of {@link resolve} is quadratic in the wrong variable.
     * Asked "which roots are mine?", the natural implementation lists the top-level containers and
     * resolves each one; but a top-level container is *by construction* somebody's private root —
     * `create` refuses a null parent and `move` refuses the top level, so the only writer is
     * `ensureUserRoot` and the set is exactly one row per account. Filtering it therefore costs one
     * permission walk per account on the instance, to answer a question about the handful of roots
     * that were actually shared. On a database with 105 accounts and no grants at all that was 104
     * walks, ~123ms, and every result discarded.
     *
     * So it is asked from the other end: what do *I* hold? Both arms are index lookups —
     * `container_owner_idx` for the root a user owns, `acl_grant_subject_idx` for the ones granted to
     * them — and neither reads a row belonging to anybody else. The cost stops tracking how many
     * accounts exist and starts tracking how much is shared with this one, which is the number the
     * answer is actually about.
     *
     * No recursion, because a root has nothing above it to inherit from: `resolve`'s `chain` for a
     * container with a null parent is that container alone, so the walk it would do is the join below.
     */
    async resolveRoots(userId: string): Promise<Map<string, PermissionLevel>> {
        const rows = await this.db.execute<{ id: string; level: number | null }>(sql`
            -- The root this user owns: admin outright, the same answer ownership gives anywhere.
            -- Unaliased throughout: the shared grantRank fragment below names the grant table in
            -- full, and an alias here would put it out of scope.
            select ${containers.id} as id, 4 as level
            from ${containers}
            where ${containers.ownerId} = ${userId}
                and ${containers.parentId} is null
                and ${containers.deletedAt} is null
            union all
            -- Roots somebody else shared, at the strongest level they were granted at.
            select ${containers.id} as id, max(${grantRank}) as level
            from ${aclGrants}
            join ${containers} on ${containers.id} = ${aclGrants.containerId}
            where ${aclGrants.subjectType} = 'user'
                and ${aclGrants.subjectId} = ${userId}
                and ${containers.parentId} is null
                and ${containers.deletedAt} is null
            group by ${containers.id}
        `);

        // `union all` rather than `union`, so a root that is both owned and granted appears twice and
        // the stronger of the two wins here — the same "strongest claim" rule the walk applies.
        const result = new Map<string, PermissionLevel>();
        for (const row of rows) {
            const level = levelFromRank(row.level);
            if (level && !permissionAtLeast(result.get(row.id), level)) {
                result.set(row.id, level);
            }
        }
        return result;
    }

    /**
     * Derives children's permissions from their parent's, which the caller has already resolved.
     * Equivalent to running the full walk per child, but one query instead of N: the recursive
     * definition means a child simply gets the parent's effective level, unless something of its own
     * — ownership, or a grant naming this user — is stronger.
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
            .groupBy(containers.id, containers.ownerId);

        for (const row of rows) {
            const candidates: (PermissionLevel | undefined)[] = [
                row.owns ? "admin" : undefined,
                levelFromRank(row.level),
                parentPermission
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

    /**
     * The service-principal rule, and the only implementation of it in the
     * codebase. A plugin service is not a user: it has no grants, no grant can be made to it, and it
     * does not inherit anything from the tree. It may read and write containers whose **type** its
     * manifest declares, and nothing else — so a mail plugin cannot read a document even when the same
     * user owns both.
     *
     * Resolution is by type rather than by the container's `pluginId`: the pluginId records who
     * created a container, and treating it as authority would make it a coupling that a type could
     * never be moved out of.
     *
     * Returns `edit` — read and write are one grade for a service, because a service that may see a
     * container's contents is by construction the thing that maintains them — or undefined. Callers
     * treat undefined as 404, exactly like {@link require} does, so a service cannot probe for the
     * existence of container ids outside its types.
     *
     * ## The one exception: a child two manifests agreed on
     *
     * A service also reaches a container inside one of its own, when **both** type manifests name each
     * other explicitly: the parent's `contains` lists the child's type, and the child's `creatableIn`
     * lists the parent's. Mail is what forced it and is the shape it is for — an attachment is a
     * `file` inside a `mail-message`, the file plugin owns `file`, and without this the mail
     * service can mirror a message and not the thing stapled to it.
     *
     * **Explicitly** is the whole safeguard, and it is why a wildcard does not count. A type that says
     * `creatableIn: ["*"]` is saying "I go anywhere", which is not the same sentence as "a mail
     * service may read me": it happens to be *placeable* inside a mail message and its author never
     * considered mail at all. Two authors naming each other is a decision; a wildcard meeting a
     * wildcard is a coincidence, and access control built on coincidences is how a plugin ends up
     * reading something nobody meant it to.
     *
     * One level rather than the whole subtree, for the same reason: a document embedded three levels
     * down inside a mirrored something is not the mirror's business, and "its own children, named in
     * both manifests" is a rule that can be checked in one query and held in the head.
     */
    async resolveService(service: ServicePrincipal, containerId: string): Promise<PermissionLevel | undefined> {
        if (service.containerTypes.length === 0) {
            return undefined;
        }
        const [row] = await this.db
            .select({ type: containers.type, parentId: containers.parentId })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        if (!row) {
            return undefined;
        }
        if (service.containerTypes.includes(row.type)) {
            return "edit";
        }
        return (await this.serviceMayReachInside(service, row.parentId, row.type)) ? "edit" : undefined;
    }

    /**
     * Whether `childType` inside this parent is the agreed-upon arrangement described in
     * {@link resolveService}: the parent is one of the service's own types, and the two manifests name
     * each other.
     *
     * Answers false when no type registry was injected, which is the safe direction: a deployment
     * without one has the narrower rule, not the wider one.
     */
    async serviceMayReachInside(
        service: ServicePrincipal,
        parentId: string | null,
        childType: string
    ): Promise<boolean> {
        if (!parentId || !this.types) {
            return false;
        }
        const [parent] = await this.db
            .select({ type: containers.type })
            .from(containers)
            .where(eq(containers.id, parentId))
            .limit(1);
        if (!parent || !service.containerTypes.includes(parent.type)) {
            return false;
        }
        return this.typesNameEachOther(parent.type, childType);
    }

    /**
     * Both halves of the containment rule, with the wildcard allowed on **one side only**.
     *
     * The parent must name the child type outright. That is the half that decides how far a service
     * reaches past its own types, and a `contains: ["*"]` read as consent here would hand the service
     * of any plugin whose container holds anything — a directory, a document section — edit on every
     * type in the product inside it. So a wildcard there still means no.
     *
     * The child's half may be a wildcard, because `creatableIn: ["*"]` is a type saying "wherever I am
     * accepted", which is a claim about nothing until a parent accepts it. A `link` is the one that
     * matters: it is how a mail folder holds a mail filed in another folder (ADR 0027), and
     * `mail-folder` names `link` in its `contains` explicitly. Refusing that combination did not make
     * the boundary tighter — it made a plugin unable to place a pointer inside its own container.
     */
    private async typesNameEachOther(parentType: string, childType: string): Promise<boolean> {
        const map = await this.types!.ready();
        const parent = map.get(parentType);
        const child = map.get(childType);
        return parent !== undefined && child !== undefined
            ? parent.contains.includes(childType) &&
                  (child.creatableIn.includes(parentType) || child.creatableIn.includes("*"))
            : false;
    }

    /**
     * The guard form of {@link resolveService}, for handlers acting on behalf of a service.
     *
     * Every success is logged. A service token is the widest credential the platform issues — it
     * reaches every container of its declared types, belonging to everybody, and no grant stands
     * between the two — so unlike a user's read, which the ACL itself vouches for, there is nothing
     * else that could later say which of somebody's containers a plugin looked at. That answer has to
     * be written down as it happens or it does not exist.
     */
    async requireService(service: ServicePrincipal, containerId: string): Promise<PermissionLevel> {
        const level = await this.resolveService(service, containerId);
        if (!level) {
            throw notFound("No such container");
        }
        this.log?.info({ audit: "service.access", pluginId: service.pluginId, containerId, level }, "service access");
        return level;
    }

    /**
     * The service form of {@link resolveChildren}. A service has nothing to inherit — its authority is
     * its type list, not its position in the tree — so a child is visible when its own type is
     * declared. A mail account holding something other than messages simply does not show it, the same
     * way a user's listing omits a sibling they cannot read.
     *
     * The exception from {@link resolveService} applies here too, and has to: a child both manifests
     * agreed on is visible in the listing as well as by id. Without this half the rule is worse than
     * useless — the mail service could create an attachment and then not see it, so every pass
     * created another one, which is exactly the bug that produced a mail with three identical files
     * stapled to it.
     */
    async resolveServiceChildren(
        service: ServicePrincipal,
        childIds: readonly string[],
        parentId?: string
    ): Promise<Map<string, PermissionLevel>> {
        const result = new Map<string, PermissionLevel>();
        if (childIds.length === 0 || service.containerTypes.length === 0) {
            return result;
        }
        const rows = await this.db
            .select({ id: containers.id, type: containers.type })
            .from(containers)
            .where(inArray(containers.id, [...childIds]));

        for (const row of rows) {
            if (service.containerTypes.includes(row.type)) {
                result.set(row.id, "edit");
            } else if (parentId && (await this.serviceMayReachInside(service, parentId, row.type))) {
                result.set(row.id, "edit");
            }
        }
        return result;
    }

    /**
     * A service may only create containers of the types it declares — the create side of the rule
     * {@link resolveService} applies to everything that already exists. 403 rather than 404 here on
     * purpose: nothing is being probed for, because the container does not exist yet, so there is no
     * existence to hide and a plain "you may not" is the more useful answer.
     */
    requireServiceType(service: ServicePrincipal, type: string): void {
        if (!service.containerTypes.includes(type)) {
            throw forbidden(`This service does not declare the container type ${type}`);
        }
    }

    // --- the one branch between a user and a service ------------------------------------------------

    /**
     * The guard every container handler goes through, whichever credential it was called with
     * (CLAUDE.md §4.2). Deliberately the only place where *permission* branches on the kind of actor:
     * seven routes each choosing their own guard is exactly how the two rules would drift apart. What
     * still branches elsewhere is ownership, in `ContainerService.create`, and that is a question about
     * the container, not about access.
     */
    async requireActor(actor: Actor, containerId: string, level: PermissionLevel): Promise<PermissionLevel> {
        return typeof actor === "string"
            ? this.require(actor, containerId, level)
            : this.requireService(actor.service, containerId);
    }

    /**
     * {@link requireActor}, for many ids at once: the ones this actor may read, and how strongly.
     *
     * The batched reads a copy is made of ask about a hundred containers, and asking the guard once
     * per container is how a batched route stays unbatched — an ACL walk to the root each, in series,
     * before any of the work begins. A user's hundred is one frontier walk ({@link resolveMany}); a
     * service's is still one call each, because `requireService` is a question about the container's
     * *type* rather than about a chain, and there is no cheaper form of it. An id absent from the map
     * is one this actor may not read, which is what every caller here already treated a refusal as.
     */
    async resolveActorMany(actor: Actor, containerIds: readonly string[]): Promise<Map<string, PermissionLevel>> {
        if (typeof actor === "string") {
            return this.resolveMany(actor, containerIds);
        }
        const levels = new Map<string, PermissionLevel>();
        for (const containerId of containerIds) {
            // A refusal is absence; a failing lookup rejects, as the user branch's walk does.
            const level = await this.requireService(actor.service, containerId).catch(absentIfNotFound);
            if (level) {
                levels.set(containerId, level);
            }
        }
        return levels;
    }

    /** {@link requireActor}'s counterpart for a page of children. */
    async resolveActorChildren(
        actor: Actor,
        parentPermission: PermissionLevel,
        childIds: readonly string[],
        parentId?: string
    ): Promise<Map<string, PermissionLevel>> {
        return typeof actor === "string"
            ? this.resolveChildren(actor, parentPermission, childIds)
            : this.resolveServiceChildren(actor.service, childIds, parentId);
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
                select c.id, c.parent_id, true as is_self, 1 as depth
                from ${containers} c
                where c.id = ${containerId}
                union all
                select parent.id, parent.parent_id, false as is_self, chain.depth + 1
                from ${containers} parent
                join chain on parent.id = chain.parent_id
                where chain.depth < ${maxTreeDepth}
            )
            select distinct g.*
            from chain
            join ${aclGrants} g on g.container_id = chain.id
            where not chain.is_self
        `);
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
            const removed = await tx.delete(aclGrants).where(eq(aclGrants.containerId, containerId)).returning({
                subjectType: aclGrants.subjectType,
                subjectId: aclGrants.subjectId,
                level: aclGrants.level
            });
            const shape = (list: readonly { subjectType: string; subjectId: string; level: string }[]) =>
                list
                    .map((grant) => `${grant.subjectType}|${grant.subjectId}|${grant.level}`)
                    .sort()
                    .join(",");
            if (shape(removed) !== shape(grants)) {
                await touchForGrants(tx, containerId);
            }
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

    /**
     * Removes one person's own grant on a container — the recipient's half of a share.
     *
     * Separate from {@link replaceGrants} because it is a different act by a different person: that
     * one is the owner deciding who reaches their tree, and needs ownership; this is somebody
     * declining what they were handed, and needs only that the grant name them. It cannot widen
     * anything, which is what makes it safe to let a non-owner call it.
     */
    async removeGrantsFor(containerId: string, userId: string): Promise<number> {
        return this.db.transaction(async (tx) => {
            const removed = await tx
                .delete(aclGrants)
                .where(
                    and(
                        eq(aclGrants.containerId, containerId),
                        eq(aclGrants.subjectType, "user"),
                        eq(aclGrants.subjectId, userId)
                    )
                )
                .returning({ id: aclGrants.id });
            if (removed.length > 0) {
                await touchForGrants(tx, containerId);
            }
            return removed.length;
        });
    }

    /**
     * The **topmost** containers somebody else shared with this user — the Shared section of the
     * sidebar, in one query.
     *
     * Topmost is the whole difficulty. A grant on a folder and a second grant on a page inside it are
     * two rows and one thing: the page is already reachable by opening the folder, so listing both
     * would put it in the sidebar twice, once at the top level of a section that is meant to be a
     * list of *what was shared*. So a granted container is dropped when any ancestor of it is granted
     * to the same person — which is the same climb {@link resolve} does, asked once for every grant
     * this account holds rather than once per container on the instance.
     *
     * Containers this user owns are excluded outright. Somebody granting the owner a level on their
     * own container changes nothing (ownership is already `admin`), and it is not a thing that was
     * *shared with* them.
     */
    async sharedWithUser(userId: string): Promise<{ containerId: string; level: PermissionLevel }[]> {
        const rows = await this.db.execute<{ id: string; level: number | null }>(sql`
            with recursive granted as (
                select c.id, max(${grantRank}) as level
                from ${aclGrants}
                join ${containers} c on c.id = ${aclGrants.containerId}
                where ${aclGrants.subjectType} = 'user'
                    and ${aclGrants.subjectId} = ${userId}
                    and c.deleted_at is null
                    and c.owner_id <> ${userId}
                group by c.id
            ),
            climb as (
                -- One row per grant, carrying that container's own parent.
                select granted.id as origin, c.parent_id as next, 1 as depth
                from granted
                join ${containers} c on c.id = granted.id
                union all
                select climb.origin, parent.parent_id, climb.depth + 1
                from ${containers} parent
                join climb on parent.id = climb.next
                where climb.depth < ${maxTreeDepth}
            )
            select granted.id as id, granted.level as level
            from granted
            where not exists (
                select 1 from climb
                where climb.origin = granted.id
                    and climb.next in (select id from granted)
            )
        `);

        const shared: { containerId: string; level: PermissionLevel }[] = [];
        for (const row of rows) {
            const level = levelFromRank(row.level);
            if (level) {
                shared.push({ containerId: row.id, level });
            }
        }
        return shared;
    }

    /**
     * The containers this user owns that carry a grant of their own — everything they have shared.
     *
     * Only the container the grant is *attached* to, never the subtree under it. That is what the
     * sidebar draws a mark on: the folder somebody shared, not the four hundred things inside it that
     * are shared as a consequence. Answered from the grants rather than from the tree, so the cost
     * tracks how much this account has shared and not how much it owns.
     */
    async sharedByUser(userId: string): Promise<string[]> {
        const rows = await this.db
            .selectDistinct({ id: containers.id })
            .from(aclGrants)
            .innerJoin(containers, eq(containers.id, aclGrants.containerId))
            .where(and(eq(containers.ownerId, userId), isNull(containers.deletedAt)));
        return rows.map((row) => row.id);
    }

    /** Every user who has any grant on this container, used to decide who to notify of a change. */
    async subjectsWithAccess(containerId: string): Promise<string[]> {
        const rows = await this.db
            .select({ subjectId: aclGrants.subjectId })
            .from(aclGrants)
            .where(and(eq(aclGrants.containerId, containerId), eq(aclGrants.subjectType, "user")));
        return rows.map((row) => row.subjectId);
    }

    /**
     * Which of `candidates` are `containerId` itself or live somewhere beneath it.
     *
     * Asked by the sync hub when a grant changes, and asked from the bottom rather than the top for a
     * reason: the answer is needed about the handful of containers this instance currently has open
     * on a socket, not about the subtree, which for somebody's home directory is the whole account.
     * So each candidate walks *up* — bounded by the depth of the tree — instead of the change walking
     * down through everything it could possibly touch.
     *
     * The changed container is its own descendant here, because it needs revalidating too.
     */
    async subtreeMembers(containerId: string, candidates: readonly string[]): Promise<Set<string>> {
        const members = new Set<string>();
        if (candidates.length === 0) {
            return members;
        }
        const list = sql.join(
            [...new Set(candidates)].map((id) => sql`${id}::uuid`),
            sql`, `
        );
        const rows = await this.db.execute<{ origin: string }>(sql`
            with recursive up as (
                select c.id as origin, c.id, c.parent_id, 1 as depth
                from ${containers} c
                where c.id in (${list})
                union all
                select up.origin, parent.id, parent.parent_id, up.depth + 1
                from ${containers} parent
                join up on parent.id = up.parent_id
                where up.depth < ${maxTreeDepth}
            )
            select distinct origin from up where id = ${containerId}
        `);
        for (const row of rows) {
            members.add(row.origin);
        }
        return members;
    }

    /**
     * Filters a list of container ids down to those the user may read. Used by search and by the tree.
     *
     * The same walk as {@link resolveMany}, asked for less. Readable and `view` are the same fact —
     * `view` is the weakest level there is, so an id the walk gives any answer for is one this reader
     * may read — and two queries expressing that would be two places to get the ACL wrong. It was two
     * queries, identical but for the aggregates, until the walk below stopped being a CTE.
     *
     * An id that names no row is absent from the result, which is how the existence check this
     * replaced behaved. Soft-deleted containers stay readable: the trash belongs to whoever could read
     * what is in it.
     */
    async filterReadable(userId: string, containerIds: readonly string[]): Promise<Set<string>> {
        return new Set((await this.resolveMany(userId, containerIds)).keys());
    }

    /**
     * How strongly this reader may read each of a list of containers — the guard's verdict, for many
     * ids at once.
     *
     * The change feed needs it: a feed carries whole container rows (ADR 0103) and `permission` is a
     * field of the DTO that belongs to the reader rather than to the container, so a page of a
     * thousand rows is a thousand permission walks unless they are done together. An id absent from
     * the map is one this user may not read — the same meaning {@link filterReadable}'s absence has.
     * The verdict matches {@link resolve} exactly: owning anything on the chain is `admin`, otherwise
     * the strongest grant anywhere on it.
     *
     * ### Why this is a loop and not a recursive CTE
     *
     * It was one — {@link resolve}'s recursion with an `origin` column threaded through it, so a
     * single walk climbed every chain at once — and it had the same fault the copy's descent had
     * before ADR 0103 took it apart, for the same reason. **A recursive CTE's cardinality is a guess
     * at ten times the seed**, and the seed here is a whole page: a thousand candidates are estimated
     * to produce ten thousand ancestors when the true number is a few dozen, and against an estimate
     * like that the planner stops believing in the index and reads `container` sequentially instead.
     *
     * Measured on a purpose-built instance, one page of a copy through the CTE: **15.1 ms** at 65,000
     * containers and **5.8 ms** at 1,170,000. That shape is what gives it away. It is a cliff in the
     * middle rather than a slope — at 65,000 rows a sequential scan looks cheap enough to choose and
     * is not, and by a million it looks expensive again so the index comes back — and nothing about
     * the reader's own page changed between those two numbers. What decided the cost was how much
     * **everybody else** had, which is exactly backwards, and a plan that happens to come out right at
     * both ends of the range is not a plan anybody chose.
     *
     * A level at a time, the frontier is a real array of primary keys, so every level is an index
     * lookup and there is nothing left to estimate. It costs one round trip per level of depth — the
     * deepest account on the development instance is seven — against one for the CTE, and each of
     * those reads only rows on the chains actually being climbed.
     *
     * ### The fan-in, which a per-chain walk cannot have
     *
     * Candidates converge. A page of a copy is a thousand ids in `id` order, and containers made
     * together sit together, so the ancestors above them are shared: the first step collapses a
     * thousand chains onto a few dozen parents and the second onto fewer still. The CTE climbed the
     * same folder once per candidate; this climbs it once and remembers who is riding on it.
     *
     * An origin also **stops as soon as it reaches `admin`**, by ownership or by a grant, because
     * nothing above can beat it. For the ordinary case — an account paging through containers it owns
     * — that is the whole walk done at the first level.
     */
    async resolveMany(userId: string, containerIds: readonly string[]): Promise<Map<string, PermissionLevel>> {
        const levels = new Map<string, PermissionLevel>();
        if (containerIds.length === 0) {
            return levels;
        }

        /*
         * Every candidate still climbing, grouped by the ancestor it has reached. The grouping is the
         * fan-in: two candidates that meet at a folder are one key from there upwards, and the list
         * behind that key is who the answer found there will be handed to.
         */
        let frontier = new Map<string, string[]>();
        for (const id of new Set(containerIds)) {
            frontier.set(id, [id]);
        }
        /** The strongest rank each candidate has been given by anything on its chain so far. */
        const strongest = new Map<string, number>();

        // A tree deep enough to reach this is a corrupt one; the bound is what stops a cycle spinning.
        for (let level = 0; level < maxTreeDepth && frontier.size > 0; level += 1) {
            const rows = await this.frontierRows(userId, [...frontier.keys()]);
            frontier = climbOneLevel(rows, frontier, strongest);
        }

        for (const [origin, rank] of strongest) {
            const level = levelFromRank(rank);
            if (level) {
                levels.set(origin, level);
            }
        }
        return levels;
    }

    /** Each frontier container's parent, whether this user owns it, and the rank of their grant on it. */
    private async frontierRows(userId: string, ids: string[]): Promise<FrontierRow[]> {
        /*
         * One row per ancestor, and no aggregate: `acl_grant_unique` makes a user's grant on a
         * container unique, so this left join cannot multiply a row and the `max()` the CTE
         * needed would be grouping a single value.
         *
         * `sql.param`, because drizzle spreads a bare array into one placeholder per element —
         * which for a page of a thousand is a thousand parameters and a syntax error where the
         * cast should be. One parameter, one array, one plan.
         */
        const rows = await this.db.execute<FrontierRow>(sql`
            select
                c.id,
                c.parent_id,
                (c.owner_id = ${userId}) as owns,
                case g.level
                    when 'admin' then 3
                    when 'edit' then 2
                    when 'view' then 1
                    else 0
                end as level
            from ${containers} c
            left join ${aclGrants} g
                on g.container_id = c.id
                and g.subject_type = 'user'
                and g.subject_id = ${userId}
            where c.id = any(${sql.param(ids)}::uuid[])
        `);
        return rows;
    }
}

/**
 * One row of {@link AclService.resolveMany}'s climb: a frontier container and what this user has on it.
 * A type alias rather than an interface, because `execute` wants a row that is a `Record`.
 */
type FrontierRow = {
    id: string;
    parent_id: string | null;
    owns: boolean;
    level: number | null;
};

/**
 * Hands each frontier row's rank to the candidates riding on it, raising `strongest`, and answers the
 * next frontier: the parents of those rows, with the candidates still short of admin grouped under them.
 */
function climbOneLevel(
    rows: FrontierRow[],
    frontier: Map<string, string[]>,
    strongest: Map<string, number>
): Map<string, string[]> {
    const next = new Map<string, string[]>();
    for (const row of rows) {
        const riding = frontier.get(row.id);
        if (!riding) {
            continue;
        }
        // Ownership anywhere on the chain is admin — the rule `resolve` states with
        // `bool_or` — and a grant is worth whatever it was made at.
        const here = row.owns ? adminRank : (row.level ?? 0);
        const climbing: string[] = [];
        for (const origin of riding) {
            const held = Math.max(strongest.get(origin) ?? 0, here);
            strongest.set(origin, held);
            if (held < adminRank) {
                climbing.push(origin);
            }
        }
        if (climbing.length === 0 || row.parent_id === null) {
            continue;
        }
        const waiting = next.get(row.parent_id);
        if (waiting) {
            waiting.push(...climbing);
        } else {
            next.set(row.parent_id, climbing);
        }
    }
    return next;
}

/**
 * Permission levels compared as integers. Postgres orders enum values by declaration, so `max(level)`
 * would work — but only for as long as nobody inserts a value in the middle of the enum, and that is
 * not a trap worth leaving lying around.
 */
const grantRank = sql`
    case ${aclGrants.level}
        when 'admin' then 3
        when 'edit' then 2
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

/**
 * Moves a container's `rev` because who may read it changed (ADR 0103).
 *
 * `permission` is on every container DTO and belongs to the reader, and a grant is not a container
 * row — so a share given, widened, narrowed or left moved nothing on the change feed. A copy that was
 * connected heard the `aclChanged` push; one that was not caught up past it and kept the level it last
 * had, and answered offline with it.
 *
 * **The granted container only, never its subtree.** The `container_rev` trigger moves `updated_at`
 * with `rev`, so touching a subtree would mark every page in a shared home directory as modified by the
 * act of sharing it, and re-send the whole subtree to every reader of it. One row is enough because a
 * permission is the strongest grant anywhere on the chain above: if a reader's level on this container
 * did not change, no level beneath it did either. The copy, handed this row with a different level
 * than it held, refreshes what it holds beneath it — see `store/permission-refresh.ts` in the desktop.
 *
 * In the caller's transaction, so "the grant changed" and "the container changed" are one fact.
 */
async function touchForGrants(tx: Queryable, containerId: string): Promise<void> {
    await tx.update(containers).set({ updatedAt: new Date() }).where(eq(containers.id, containerId));
}
