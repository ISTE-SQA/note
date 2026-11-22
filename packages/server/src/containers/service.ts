import { appendAfter, between } from "@note/container-model";
import type {
    ChildrenSort,
    Container,
    ContainerPage,
    CopyContainerRequest,
    CreateContainerRequest,
    MoveContainerRequest,
    PermissionLevel,
    SortDirection,
    UpdateContainerRequest
} from "@note/protocol";
import { and, asc, count, desc, eq, inArray, isNull, notInArray, sql, type SQL } from "drizzle-orm";
import { LoroDoc } from "loro-crdt";
import { uuidv7 } from "uuidv7";
import type { Actor, ServiceActor } from "../auth/principal.js";
import type { Database, Queryable, Transaction } from "../db/index.js";
import { containers, type ContainerRow } from "../db/schema.js";
import { badRequest, conflict, forbidden, notFound } from "../http/errors.js";
import type { Logger } from "../logger.js";
import type { AclService } from "./acl.js";
import type { ContentWriter } from "./content.js";
import type { TreeService } from "./tree.js";
import type { ContainerTypeDescriptor, ContainerTypeRegistry } from "./registry.js";
import { splitSecrets, type SecretStore } from "./secrets.js";

/**
 * Container CRUD and the containment tree (Note.md §3.1).
 *
 * Every method takes the acting {@link Actor} — a user id, or a plugin service (D9) — and resolves
 * permissions through {@link AclService} — there is no "trusted" entry point that skips the guard,
 * because the moment one exists everything drifts towards using it. Which of the two rules applies is
 * decided inside the guard, so the methods below are one code path rather than two.
 */

/** The one type that points somewhere else instead of holding something. See {@link linkTarget}. */
const linkType = "link";

/** The options of one page of `ContainerService.children`. */
type ChildrenOptions = Parameters<ContainerService["children"]>[2];

/**
 * How many live containers a purge will lift out of the way before refusing to run at all.
 *
 * A delete marks its whole subtree, so finding anything alive under one is already an anomaly and a
 * handful of them is a thing to repair quietly. A vast number of them is a thing to be told about:
 * see {@link ContainerService.purgeSubtree}.
 */
const rescueLimit = 50;

/**
 * How many levels {@link ContainerService.discardChildren} descends before it refuses.
 *
 * A mirror's own subtree is shallow by construction — a message, its uploads, and nothing below that
 * — so this is not a limit anything legitimate approaches. It is here because the walk is a loop over
 * a frontier the database fills in, and a loop like that with no bound is one cycle away from never
 * returning.
 */
const maxDiscardDepth = 32;

/**
 * A listing filter on the title a reader actually **sees**.
 *
 * A `link` stores no title of its own and shows its target's (§2.3, and `ContainerRow` in the shell
 * resolves it exactly this way round: the target's, always, never the empty string underneath). A
 * folder of links is not a corner case here — a wiki category is nothing but links — so a filter on
 * `container.title` alone would answer "no matches" for every row on the screen.
 *
 * The subquery is correlated on a column with its own partial index (`container_link_target_idx`),
 * and runs only for rows that got this far: the parent is already fixed by the keyset conditions
 * beside this one, so the scan is over one level rather than the table.
 *
 * `%` and `_` are escaped, because a search box is a text field and somebody typing `100%` means the
 * three characters rather than "anything at all".
 */
function displayedTitle(): SQL {
    return sql`(case
        when ${containers.linkTargetId} is null then ${containers.title}
        else coalesce((select target.title from ${containers} as target where target.id = ${containers.linkTargetId}), '')
    end)`;
}

/** The `ilike` pattern for a filter box's text: `%` and `_` are characters somebody typed. */
function likePattern(query: string): string {
    return `%${query.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

/**
 * The expression a listing is ordered by, per {@link ChildrenSort}.
 *
 * `tree` is the fractional index, which is what every listing was ordered by before there was a
 * choice — and it is the only one of the four that is a *decision somebody made* rather than a fact
 * about the row.
 *
 * **`title` reads through a link, exactly as the filter above does**, because a wiki category is
 * nothing but links and ordering four hundred of them by the empty string they each store is not an
 * ordering. Note what that costs, because it is not nothing and the filter does not pay it: a link
 * whose *target* this reader may not see still takes its place in the order, so its position is a
 * weak statement about a title nobody granted them. `matchedWithinReach` can undo the filter's
 * version of this by dropping the row after the ACL has answered; an ordering has no such move —
 * the row is legitimately in the listing, and only its index leaks. It is worth knowing about the
 * day a sharing UI ships; today no user can hold a link to something they cannot read.
 */
function sortExpression(sort: ChildrenSort): SQL {
    switch (sort) {
        case "title":
            return displayedTitle();
        case "updated":
            return shownUpdatedSql();
        case "created":
            return shownCreatedSql();
        case "tree":
            return sql`${containers.sortKey}`;
    }
}

/**
 * The two date orderings, as the reader means them (ADR 0184).
 *
 * `coalesce` in the `order by` rather than a column, because these are the only two queries in the
 * server that ask a container for a date and neither has ever had an index to lose: a level is paged
 * under `container_parent_sort_idx` and then ordered within the parent. The search index, where the
 * same dates carry every filter in the instance, stores them resolved instead.
 *
 * {@link shownCursorValue} has to agree with this exactly — a keyset cursor compared against a
 * different expression from the one the page was ordered by is a page boundary that skips rows.
 */
function shownUpdatedSql(): SQL {
    return sql`coalesce(${containers.sourceUpdatedAt}, ${containers.sourceCreatedAt}, ${containers.updatedAt})`;
}

function shownCreatedSql(): SQL {
    return sql`coalesce(${containers.sourceCreatedAt}, ${containers.createdAt})`;
}

/** The same two expressions evaluated in TypeScript, for the row the cursor names. */
function shownCursorValue(row: ContainerRow, sort: "updated" | "created"): string {
    const shown =
        sort === "updated"
            ? (row.sourceUpdatedAt ?? row.sourceCreatedAt ?? row.updatedAt)
            : (row.sourceCreatedAt ?? row.createdAt);
    return shown.toISOString();
}

export interface ContainerChangeEvent {
    containerId: string;
    parentId: string | null;
    change: "created" | "updated" | "moved" | "deleted" | "restored" | "aclChanged";
}

export interface RemoveOptions {
    /**
     * Whether this delete is a person's, and therefore an entry in their trash. Default `true`.
     * See {@link ContainerService.remove}.
     */
    subject?: boolean;
}

/** Containers as rows: create, read, move, trash and restore, behind the ACL, announcing every change. */
export class ContainerService {
    /**
     * Everyone who wants to hear about a structural change. Registered by the app: the sync hub pushes
     * it to open sockets, the search service reindexes the row.
     *
     * It was a single assignable callback until Milestone 5, which is why a rename only became
     * *matchable* at the next bounded sweep — the hub had already claimed the slot, so search could not
     * subscribe. A list costs nothing and removes a whole class of "why is my new title not found yet".
     */
    private readonly listeners = new Set<(event: ContainerChangeEvent) => void>();

    onChange(listener: (event: ContainerChangeEvent) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /**
     * The tree documents (ADR 0003). Attached rather than injected because the tree service needs the
     * CRDT service and the sync hub, and both are built after this one — and because the unit suites
     * that exercise containment on its own have no CRDT service to give it.
     *
     * With one attached, the document decides where a container sits and the columns are written from
     * it. Without one, the columns decide, which is what they did before ADR 0003 and is still correct
     * for a single writer; the app always attaches one, so a running server is never in that state.
     */
    private tree: TreeService | undefined;

    attachTree(tree: TreeService): void {
        this.tree = tree;
    }

    /**
     * How {@link purgeSubtree} drops the blob references of what it is about to delete.
     *
     * Attached rather than injected for the same reason as the tree: `BlobService` is built after
     * this one and needs the ACL guard this one shares. Absent — the unit suites — a purge still
     * deletes the rows, and the reference rows go with them by cascade; the count they leave behind
     * is the reason a running server always attaches this.
     */
    private dereferenceBlobs: ((tx: Queryable, containerIds: readonly string[]) => Promise<number>) | undefined;

    /**
     * What writes a new container's markdown when the request carries it (`content`). Attached for the
     * same reason as the tree: the writer publishes through the sync hub, which is built after this.
     * Absent — the unit suites — a create that asks for content is refused rather than made blank.
     */
    private content: ContentWriter | undefined;

    attachContent(content: ContentWriter): void {
        this.content = content;
    }

    attachBlobDereference(dereference: (tx: Queryable, containerIds: readonly string[]) => Promise<number>): void {
        this.dereferenceBlobs = dereference;
    }

    /**
     * Tells the listeners about a change this service did not make — a peer's structural edit, mirrored
     * out of a tree document by {@link TreeService.reconcile}. It goes through the same fan-out as a
     * REST change so the sidebar cannot tell the two apart, which is the point.
     */
    announce(event: ContainerChangeEvent): void {
        this.emit(event);
    }

    constructor(
        private readonly db: Database,
        private readonly acl: AclService,
        private readonly types: ContainerTypeRegistry,
        private readonly log: Logger,
        /**
         * Where the credential half of a configured container's `config` goes (ADR 0010). Optional
         * because most of this class has nothing to do with secrets and every test that constructs a
         * container service would otherwise have to know about them; absent, a type that declares
         * secrets simply cannot be configured, which is the safe failure.
         */
        private readonly secrets?: SecretStore
    ) {}

    /**
     * The user's private root, created on first use. Doing it lazily rather than at signup means an
     * account that was created before roots existed still works, and there is one code path instead
     * of two.
     */
    async ensureUserRoot(userId: string): Promise<Container> {
        const [existing] = await this.db
            .select()
            .from(containers)
            .where(
                and(
                    eq(containers.ownerId, userId),
                    isNull(containers.parentId),
                    eq(containers.type, "directory"),
                    isNull(containers.deletedAt)
                )
            )
            .orderBy(asc(containers.createdAt))
            .limit(1);

        if (existing) {
            return toDto(existing, "admin", await this.hasChildren(existing.id));
        }

        const id = uuidv7();
        const [created] = await this.db
            .insert(containers)
            .values({
                id,
                type: "directory",
                pluginId: (await this.types.describeType("directory")).pluginId,
                parentId: null,
                rootId: id,
                sortKey: appendAfter(null),
                title: "Home",
                icon: "house",
                ownerId: userId
            })
            .returning();

        this.log.info({ userId, containerId: id }, "created private root");
        return toDto(created!, "admin");
    }

    async roots(userId: string): Promise<Container[]> {
        const own = await this.ensureUserRoot(userId);

        // Shared roots: the top-level containers somebody granted this user, asked from the grants
        // rather than by filtering every root on the instance (see `AclService.resolveRoots`).
        const permissions = await this.acl.resolveRoots(userId);
        permissions.delete(own.id);
        if (permissions.size === 0) {
            // The overwhelmingly common case — nothing is shared at the top level — and it costs
            // nothing beyond the index probe that established it.
            return [own];
        }

        const ids = [...permissions.keys()];
        const [rows, counts] = await Promise.all([
            this.db.select().from(containers).where(inArray(containers.id, ids)).orderBy(asc(containers.sortKey)),
            this.childCounts(ids)
        ]);

        return [own, ...rows.map((row) => toDto(row, permissions.get(row.id)!, counts.get(row.id) ?? false))];
    }

    async get(actor: Actor, containerId: string): Promise<Container> {
        const permission = await this.acl.requireActor(actor, containerId, "view");
        const row = await this.row(containerId);
        return toDto(row, permission, await this.hasChildren(containerId));
    }

    async children(
        actor: Actor,
        parentId: string,
        options: {
            after?: string | undefined;
            limit: number;
            includeDeleted: boolean;
            query?: string | undefined;
            sort?: ChildrenSort | undefined;
            dir?: SortDirection | undefined;
            type?: string | undefined;
        }
    ): Promise<ContainerPage> {
        const parentPermission = await this.acl.requireActor(actor, parentId, "view");

        // Keyset pagination on (the sorted value, id): stable while other people are inserting
        // siblings, which an offset would not be. The default value is the fractional index, which is
        // what this was before a listing could be reordered.
        //
        // The cursor has to be a child of the parent being listed. A bare lookup answered "no such
        // container" for an id that does not exist and succeeded for one that does — anywhere on the
        // instance, with no permission involved — which made this the one place a container id could
        // be told apart from a made-up one. That is precisely the distinction `require` throws 404 to
        // erase. A cursor from somewhere else is a malformed cursor, and says so.
        const sort = options.sort ?? "tree";
        const ascending = (options.dir ?? "asc") === "asc";
        const order = sortExpression(sort);
        const conditions = await this.childConditions(parentId, options, sort, order, ascending);

        const rows = await this.db
            .select()
            .from(containers)
            .where(and(...conditions))
            // The tie-break is the id, in the same direction, because that is the second half of the
            // keyset comparison above: two containers created in the same millisecond, or two rows
            // called the same thing, must page in the order the cursor assumes they are in.
            .orderBy(ascending ? asc(order) : desc(order), ascending ? asc(containers.id) : desc(containers.id))
            .limit(options.limit + 1);

        const page = rows.slice(0, options.limit);
        const permissions = await this.acl.resolveActorChildren(
            actor,
            parentPermission,
            page.map((row) => row.id),
            parentId
        );

        // A child the user cannot read is omitted entirely rather than shown as a placeholder: the
        // sidebar must not leak the existence of siblings, only embeds do that deliberately (§3.3).
        const readable = page.filter((row) => permissions.has(row.id));
        const visible = options.query ? await this.matchedWithinReach(actor, readable, options.query) : readable;
        const childCounts = await this.childCounts(visible.map((row) => row.id));

        return {
            items: visible.map((row) => toDto(row, permissions.get(row.id)!, childCounts.get(row.id) ?? false)),
            nextCursor: rows.length > options.limit ? (page[page.length - 1]?.id ?? null) : null
        };
    }

    /**
     * The WHERE of one page of {@link children}: the parent, the trash, the keyset cursor under this
     * order, the type and the filter, in that order.
     */
    private async childConditions(
        parentId: string,
        options: ChildrenOptions,
        sort: ChildrenSort,
        order: SQL,
        ascending: boolean
    ): Promise<SQL[]> {
        const cursor = options.after ? await this.cursorRow(parentId, options.after) : undefined;
        const conditions = [eq(containers.parentId, parentId)];
        if (!options.includeDeleted) {
            conditions.push(isNull(containers.deletedAt));
        }
        if (cursor) {
            // The cursor's *own* value under this order, so that a page boundary means the same thing
            // the ORDER BY does. Resolved in TypeScript rather than as a correlated subquery because
            // the row is already in hand — only a link's displayed title needs a second lookup.
            const at = await this.cursorValue(cursor, sort);
            conditions.push(
                ascending
                    ? sql`(${order}, ${containers.id}) > (${at}, ${cursor.id})`
                    : sql`(${order}, ${containers.id}) < (${at}, ${cursor.id})`
            );
        }
        if (options.type) {
            conditions.push(eq(containers.type, options.type));
        }
        if (options.query) {
            conditions.push(this.filterMatches(options.query, conditions, order, ascending, options.limit + 1));
        }
        return conditions;
    }

    /**
     * Drops a link that matched only because of a title its reader may not see.
     *
     * {@link filterMatches} deliberately reaches through a link to the container it points at, because
     * that is the title on the screen and a folder of links — a wiki category is nothing else — would
     * otherwise match nothing at all. Reaching through it in SQL means reaching past the guard, and a
     * filter that can be typed at repeatedly is an oracle: ask for "acquisition", "acquisitions",
     * "acquisition of" and a row that appears and disappears has told you a word from a title nobody
     * granted you.
     *
     * So the reach is undone here, where the ACL has already answered for the page. A link whose own
     * title matches is kept on its own merit; one that matched through its target is kept only if the
     * reader can reach the target. The listing is shorter than the page it came from either way,
     * which is already true of every row the ACL removed above, and the cursor is unaffected because
     * it is taken from the SQL page rather than from what survives this.
     *
     * A **service** is not filtered: its authority is its type list rather than a tree walk (ADR 0010),
     * and `resolveServiceChildren` has already applied it to these rows.
     */
    private async matchedWithinReach(actor: Actor, rows: ContainerRow[], query: string): Promise<ContainerRow[]> {
        if (typeof actor !== "string") {
            return rows;
        }
        const needle = query.toLowerCase();
        const throughTarget = rows.filter(
            (row) => row.linkTargetId !== null && !row.title.toLowerCase().includes(needle)
        );
        if (throughTarget.length === 0) {
            return rows;
        }
        const reachable = await this.acl.filterReadable(
            actor,
            throughTarget.map((row) => row.linkTargetId!)
        );
        return rows.filter(
            (row) =>
                row.linkTargetId === null || row.title.toLowerCase().includes(needle) || reachable.has(row.linkTargetId)
        );
    }

    /**
     * Every live container of one type, for the **service** that owns that type (ADR 0010).
     *
     * A plugin service is stateless by construction and has to be able to answer "what exists" after
     * a restart; events only tell it what changed while it was listening. Ordered by id — which is a
     * UUIDv7, so it is creation order — rather than by sibling position, because this crosses parents
     * and there is no one level to be ordered within.
     *
     * There is no user form of this on purpose. Listing by type across the whole instance is what
     * search does, with the ACL applied per hit; a service's authority is its type list instead, and
     * mixing the two rules in one method is how one of them gets forgotten.
     */
    async listByType(
        actor: ServiceActor,
        type: string,
        options: { after?: string | undefined; limit: number }
    ): Promise<ContainerPage> {
        this.acl.requireServiceType(actor.service, type);
        const conditions = [eq(containers.type, type), isNull(containers.deletedAt)];
        if (options.after) {
            conditions.push(sql`${containers.id} > ${options.after}`);
        }
        const rows = await this.db
            .select()
            .from(containers)
            .where(and(...conditions))
            .orderBy(asc(containers.id))
            .limit(options.limit + 1);

        const page = rows.slice(0, options.limit);
        const childCounts = await this.childCounts(page.map((row) => row.id));
        return {
            items: page.map((row) => toDto(row, "edit", childCounts.get(row.id) ?? false)),
            nextCursor: rows.length > options.limit ? (page[page.length - 1]?.id ?? null) : null
        };
    }

    async create(actor: Actor, request: CreateContainerRequest): Promise<Container> {
        if (request.parentId === null) {
            // Roots are not user-creatable: the private one is implicit and shared ones are an
            // administrative act, which Milestone 5's settings dialog will expose. A service is
            // refused here for a second reason as well — see the ownership rule below.
            throw badRequest("A container must have a parent");
        }

        const parentPermission = await this.acl.requireActor(actor, request.parentId, "edit");
        const parent = await this.row(request.parentId);
        if (parent.deletedAt) {
            throw conflict("Cannot create inside a deleted container");
        }
        const descriptor = await this.types.assertCreatableIn(request.type, parent.type);
        await this.assertServiceMayCreateIn(actor, parent.id, descriptor.type);
        const linkTargetId = await this.linkTarget(actor, request, descriptor.type);
        // Asked before anything is written, so a text that cannot go in is a refusal, not a blank row.
        const content = request.content;
        await this.assertContentWritable(content, descriptor.type);
        const seed = this.firstDocument(actor, descriptor, request);

        /*
         * **A container belongs to whoever owns the tree it is in** — always the parent's owner, for a
         * person and for a plugin service alike (D9, §3.5).
         *
         * The service half was always this and is the case it was written for: a mail plugin's service
         * creating message containers under the mail-account container a user configured, and those
         * messages belonging to that user. What changed is the other half. A person creating something
         * inside a folder somebody shared with them used to own what they made, which put a container
         * they own inside a tree they do not — so the owner of the folder was not `admin` on the page
         * in it, could not share the folder and have the page follow, and could not delete their own
         * folder without leaving somebody else's row inside it. Sharing a directory is meant to be one
         * decision about one subtree; ownership that changes hands halfway down is a second, invisible
         * one.
         *
         * Nothing is given up by it. A collaborator with `edit` still creates, edits, moves and deletes
         * exactly as before — that is what the grant says — and the row they made is governed by the
         * grants that govern everything around it. What they do not get is authority over it, because
         * authority follows the tree and never the keystroke (ADR 0112).
         *
         * It is also why a service creating a root is refused above rather than special-cased: a root
         * has no parent to take an owner from, and a root belongs to a person.
         */
        const ownerId = parent.ownerId;
        // The creator's own permission on what they just made: whatever they hold over the parent,
        // which is what the new row inherits. "edit" is the one grade a service ever has.
        const permission: PermissionLevel = parentPermission;

        // The credentials are taken out of the configuration before it is stored, so `container.config`
        // — which is returned with the container to anyone who may see it — has never held one.
        const { config, secrets } = splitSecrets(request.config, descriptor.secrets);

        // The caller's id when there is one, and ours otherwise (ADR 0045). Checked rather than left
        // to the primary key so the answer is a conflict a caller can act on, not a 500.
        const id = request.id ?? uuidv7();
        if (request.id) {
            await this.assertIdUnused(request.id);
        }
        const [created] = await this.db
            .insert(containers)
            .values({
                id,
                type: descriptor.type,
                pluginId: descriptor.pluginId,
                parentId: parent.id,
                rootId: parent.rootId,
                sortKey: await this.placeOnInsert(id, parent.id),
                title: request.title,
                icon: request.icon ?? descriptor.icon,
                ownerId,
                config,
                linkTargetId,
                // The writer's claim about the system this stands for, or nothing (ADR 0184). A
                // mirror sets them; everything made here leaves them null and is dated by the two
                // columns above.
                sourceCreatedAt: asInstant(request.sourceCreatedAt),
                sourceUpdatedAt: asInstant(request.sourceUpdatedAt)
            })
            .returning();

        await this.writeSecrets(id, descriptor.pluginId, secrets);
        try {
            await this.writeFirstContent(actor, id, content, seed);
        } finally {
            // Announced even when the text failed: the row exists either way, and a tree that was
            // never told about it would be wrong about more than one message.
            this.emit({ containerId: id, parentId: parent.id, change: "created" });
        }
        return toDto(created!, permission);
    }

    /**
     * Refuses a service creating a type it does not declare, except inside a container that is one of
     * its own types. A person passes untouched.
     */
    private async assertServiceMayCreateIn(actor: Actor, parentId: string, type: string): Promise<void> {
        if (typeof actor !== "string" && !actor.service.containerTypes.includes(type)) {
            // A type the service does not declare is allowed inside a container that *is* one of its
            // types — a mail attachment is a `file` in a `mail-message` — and nowhere else. See
            // `AclService.resolveService`, where the same rule governs reading it afterwards; without
            // both halves a service could create a child and then not be able to fill it.
            if (!(await this.acl.serviceMayReachInside(actor.service, parentId, type))) {
                this.acl.requireServiceType(actor.service, type);
            }
        }
    }

    /** Refuses a create's markdown `content` when this type's content is not something the platform writes. */
    private async assertContentWritable(content: string | undefined, type: string): Promise<void> {
        if (content !== undefined && !(this.content && (await this.content.writable(type)))) {
            throw badRequest(`A ${type} container's content is not markdown, so the platform cannot write it`);
        }
    }

    /** A conflict when a caller-chosen container id is already taken (ADR 0045). */
    private async assertIdUnused(id: string): Promise<void> {
        const [existing] = await this.db
            .select({ id: containers.id })
            .from(containers)
            .where(eq(containers.id, id))
            .limit(1);
        if (existing) {
            throw conflict("A container with that id already exists");
        }
    }

    /** Writes a new container's markdown or first document, both already checked as writable by `create`. */
    private async writeFirstContent(
        actor: Actor,
        id: string,
        content: string | undefined,
        seed: Uint8Array | undefined
    ): Promise<void> {
        if (content !== undefined && content.length > 0) {
            // Before the event, which is the point: whoever hears "created" and reads the text
            // finds it there.
            await this.content!.apply(id, content, "replace");
        }
        if (seed) {
            // The same before-the-event, for a layout only its plugin knows (ADR 0223).
            await this.content!.seed(
                id,
                seed,
                typeof actor === "string" ? undefined : `plugin:${actor.service.pluginId}`
            );
        }
    }

    /**
     * The bytes of a create's `crdt`, or a refusal — asked before the row is written, like `content`,
     * so a document that cannot go in is an error and not an empty container (ADR 0223).
     *
     * A person who may create here could have opened the new container and written the same bytes
     * over the socket a moment later, so this grants nothing that create and `edit` did not already.
     * The refusals are the ones that write keeps: a type the platform authors, and for a service, any
     * type but its own (`PUT /api/containers/:id/crdt`). The bytes are imported into a scratch document
     * first, so garbage is a 400 here rather than a row whose document fails to load.
     */
    private firstDocument(
        actor: Actor,
        descriptor: ContainerTypeDescriptor,
        request: CreateContainerRequest
    ): Uint8Array | undefined {
        if (request.crdt === undefined) {
            return undefined;
        }
        if (request.content !== undefined) {
            throw badRequest("A container is created with `content` or with `crdt`, not both");
        }
        if (request.linkTo) {
            throw badRequest("A link has no document of its own");
        }
        if (descriptor.serverAuthored) {
            throw badRequest(`A ${descriptor.type} container's content is written by the platform`);
        }
        if (typeof actor !== "string" && !actor.service.containerTypes.includes(descriptor.type)) {
            throw forbidden(`A service writes the document of its own types only, and ${descriptor.type} is not one`);
        }
        if (!this.content) {
            throw badRequest("This server cannot write a document as the container is created");
        }
        const bytes = Buffer.from(request.crdt, "base64");
        if (bytes.length === 0) {
            throw badRequest("`crdt` was empty or not base64");
        }
        try {
            new LoroDoc().import(bytes);
        } catch {
            throw badRequest("`crdt` is not a Loro update");
        }
        return bytes;
    }

    /**
     * Stores the credential half of a configuration, if there is one and there is somewhere to put it.
     *
     * Refusing loudly when there is not is the point: a deployment with no secret store that silently
     * dropped the password would produce an account that exists, looks configured, and cannot log in.
     */
    private async writeSecrets(
        containerId: string,
        pluginId: string,
        secrets: Record<string, string | null>
    ): Promise<void> {
        if (Object.keys(secrets).length === 0) {
            return;
        }
        if (!this.secrets) {
            throw badRequest("This server cannot store credentials for containers");
        }
        await this.secrets.set(containerId, pluginId, secrets);
    }

    async update(actor: Actor, containerId: string, patch: UpdateContainerRequest): Promise<Container> {
        const permission = await this.acl.requireActor(actor, containerId, "edit");
        // Reconfiguring an account goes through the same split as creating one, so a password cannot
        // reach `config` by the back door of an edit.
        let config = patch.config;
        if (patch.config !== undefined) {
            const existing = await this.row(containerId);
            const descriptor = await this.types.describeType(existing.type);
            this.assertMayConfigure(actor, existing, descriptor.secrets);
            const split = splitSecrets(patch.config, descriptor.secrets);
            config = split.config;
            await this.writeSecrets(containerId, descriptor.pluginId, split.secrets);
        }
        const [updated] = await this.db
            .update(containers)
            .set({
                ...(patch.title !== undefined && { title: patch.title }),
                ...(patch.icon !== undefined && { icon: patch.icon }),
                ...(patch.color !== undefined && { color: patch.color }),
                ...(patch.config !== undefined && { config }),
                // Absent leaves the source's dates alone, which is what every patch that is not about
                // the upstream must do: a rename is not an edit somebody made on a wiki (ADR 0184).
                ...(patch.sourceCreatedAt !== undefined && { sourceCreatedAt: asInstant(patch.sourceCreatedAt) }),
                ...(patch.sourceUpdatedAt !== undefined && { sourceUpdatedAt: asInstant(patch.sourceUpdatedAt) }),
                updatedAt: new Date()
            })
            .where(eq(containers.id, containerId))
            .returning();

        if (!updated) {
            throw notFound("No such container");
        }
        this.emit({ containerId, parentId: updated.parentId, change: "updated" });
        return toDto(updated, permission, await this.hasChildren(containerId));
    }

    /**
     * **The configuration of a container that holds a credential is its owner's** (ADR 0112), and so
     * is the credential.
     *
     * A stored secret is used wherever the configuration beside it says: a mail account's password is
     * sent to `host`, a wiki's to `url`, a chat server's token to `url`. `edit` on the container was
     * enough to change any of those fields, and `SecretStore.set` leaves a credential that is not
     * mentioned alone — which is what lets an owner change a host without retyping a password, and
     * is exactly what let a collaborator point the owner's account at a server of their own and have
     * the owner's password delivered to it on the next pass. The same shape ADR 0112 closed elsewhere:
     * a grant meant as access carrying the owner's authority — here, their credential.
     *
     * So for a type that declares secrets, `config` and the secrets themselves are written by the
     * owner or by the plugin's own service, and by nobody a grant names. A **service** is exempt
     * because it is the thing the credential was given to: the mirror writes `lastCheckedAt` and a
     * refreshed token back through this same door, and a service has no ACL to be a grantee of. A type
     * with no secrets is untouched: a calendar event's dates and a file's metadata are ordinary content,
     * and `edit` is what editing content costs.
     */
    private assertMayConfigure(actor: Actor, row: ContainerRow, secrets: readonly string[]): void {
        if (typeof actor !== "string" || secrets.length === 0 || row.ownerId === actor) {
            return;
        }
        throw forbidden("Only the owner may change the configuration or credentials of this account");
    }

    /** {@link assertMayConfigure}, for the route that writes a credential on its own. */
    async requireMayConfigure(actor: Actor, containerId: string): Promise<void> {
        const row = await this.row(containerId);
        const descriptor = await this.types.describeType(row.type);
        this.assertMayConfigure(actor, row, descriptor.secrets);
    }

    /**
     * Validates the target of a link, and refuses one anywhere else (§2.3).
     *
     * Three rules, each with a reason: only a `link` carries one, because a container that is both a
     * thing and a pointer to a thing has two answers to every question about it; the target must be
     * readable, because a link to something you cannot open would tell you it exists; and a link to a
     * link is collapsed to what that one points at, so a chain can never grow a cycle or a dangling
     * middle.
     */
    private async linkTarget(actor: Actor, request: CreateContainerRequest, type: string): Promise<string | null> {
        if (type !== linkType) {
            if (request.linkTo) {
                throw badRequest(`A ${type} cannot be a link`);
            }
            return null;
        }
        if (!request.linkTo) {
            throw badRequest("A link needs something to point at");
        }
        await this.acl.requireActor(actor, request.linkTo, "view");
        const target = await this.row(request.linkTo);
        if (target.deletedAt) {
            throw conflict("Cannot link to a deleted container");
        }
        return target.linkTargetId ?? target.id;
    }

    /**
     * Moves a container to a new parent and/or position. Both the cycle check and the write happen in
     * one transaction: checking outside it would let two concurrent moves each see a legal tree and
     * together produce a cycle.
     */
    async move(actor: Actor, containerId: string, request: MoveContainerRequest): Promise<Container> {
        const permission = await this.acl.requireActor(actor, containerId, "edit");
        if (request.parentId === null) {
            throw badRequest("A container cannot be moved to the top level");
        }
        await this.acl.requireActor(actor, request.parentId, "edit");
        await this.assertMayReparent(containerId, request.parentId);
        // Warmed before the transaction opens: the type map is read inside it, and a cold cache would
        // have the transaction waiting on a second connection from the same pool.
        await this.types.ready();

        const moved = await this.db.transaction(async (tx) => {
            const [container] = await tx.select().from(containers).where(eq(containers.id, containerId)).limit(1);
            if (!container) {
                throw notFound("No such container");
            }
            const [parent] = await tx.select().from(containers).where(eq(containers.id, request.parentId!)).limit(1);
            if (!parent) {
                throw notFound("No such parent");
            }

            if (parent.id === container.id) {
                throw badRequest("A container cannot contain itself");
            }
            /*
             * **Into the trash is not a move.** `create` has always refused a trashed parent and the
             * tree reconciler refuses a peer's placement under one ("the parent is in the trash"), but
             * this did not — so the one remaining way to put a live container inside a deleted one was
             * to drag it there. What that produces is a row nothing lists and the sweep eventually
             * finds: invisible in the sidebar, still findable by search, and on a timer.
             */
            if (parent.deletedAt !== null) {
                throw conflict("That folder is in the trash. Restore it first.");
            }
            await this.assertNotInOwnSubtree(tx, container.id, parent.id);

            await this.types.assertCreatableIn(container.type, parent.type);

            // The document first: it is what decides where the container ends up, and a move it
            // refuses (because it would swallow the mover) must not reach the columns. If the
            // transaction below then fails, the reconciler brings SQL back to what the document says
            // — which is the right direction for the two to disagree in.
            const sortKey = this.tree
                ? await this.tree.relocate(containerId, parent.id, request.index)
                : await this.positionKey(tx, parent.id, request.index, container.id);
            const [row] = await tx
                .update(containers)
                .set({ parentId: parent.id, rootId: parent.rootId, sortKey, updatedAt: new Date() })
                .where(eq(containers.id, containerId))
                .returning();

            // The subtree follows its new root, otherwise subtree queries would answer wrongly.
            if (row!.rootId !== container.rootId) {
                await this.rerootSubtree(tx, containerId, row!.rootId);
            }
            return row!;
        });

        this.emit({ containerId, parentId: moved.parentId, change: "moved" });
        return toDto(moved, permission, await this.hasChildren(containerId));
    }

    /** Refuses a move whose new parent is the container itself or one of its descendants. */
    private async assertNotInOwnSubtree(tx: Transaction, containerId: string, parentId: string): Promise<void> {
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
    private async rerootSubtree(tx: Transaction, containerId: string, rootId: string): Promise<void> {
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

    /**
     * Whether the container may be moved under this parent.
     *
     * One rule, and it is about ownership rather than about grants — see below.
     *
     * There used to be a second: a move that carried a container from under one set of grants to under
     * another was a sharing decision wearing a different hat, so it asked for `admin`. Nothing can
     * reach that case any more. Inheritance does not break (ADR 0112) and an account has exactly one
     * root, so every move that survives the check below is a move inside one tree, where the grants
     * that governed the container before are the ones that govern it after. Moving something between
     * two folders of a project shared as a whole tells nobody anything they could not already read.
     */
    private async assertMayReparent(containerId: string, parentId: string): Promise<void> {
        const container = await this.row(containerId);
        const parent = await this.row(parentId);
        /*
         * **Nothing ever crosses between two people's trees** (ADR 0112). A move that would put this
         * container under somebody else's is refused outright — for the owner of either side, for an
         * administrator, for anyone — because ownership follows the tree and a container that moved
         * would have to change hands to keep that true. Ownership is the one thing sharing does not
         * negotiate.
         *
         * The gesture is not lost, it is answered differently: dragging something out of a shared
         * folder and into your own tree leaves a **link** there, which is a second name for a thing
         * that stays where it is and where its owner can still see it. The sidebar decides that before
         * the mouse comes up (§6.2), so this is the backstop rather than the message anybody reads.
         */
        if (parent.ownerId !== container.ownerId) {
            throw forbidden("A container cannot be moved into somebody else's tree. Make a link instead.");
        }
    }

    /**
     * Duplicates a container — the sidebar's copy-and-paste (§2.3).
     *
     * **Shallow, deliberately.** The copy gets the original's row and its CRDT content, and none of
     * its children. A document's embeds are part of its text, so the copy embeds the same containers
     * the original does: one page about two things rather than a second set of the things. Deep-copy
     * would have to rewrite every embed in the source as it went, and a "copy" that quietly makes six
     * more containers is not what the menu item says.
     *
     * Which types may be copied at all is the type's own answer (`copyable`): a chat is a record of
     * what was said, a file is bytes that belong to one upload, and a directory is a place whose whole
     * content is what is in it — none of the three has a meaningful shallow copy.
     */
    async copy(actor: Actor, containerId: string, request: CopyContainerRequest): Promise<Container> {
        await this.acl.requireActor(actor, containerId, "view");
        const source = await this.row(containerId);
        if (source.deletedAt) {
            throw conflict("Cannot copy a deleted container");
        }
        const descriptor = await this.types.describeType(source.type);
        if (!descriptor.copyable) {
            throw badRequest(`A ${descriptor.label} cannot be copied`);
        }

        const created = await this.create(actor, {
            type: source.type,
            parentId: request.parentId,
            title: source.title,
            icon: source.icon,
            config: (source.config as Record<string, unknown> | null) ?? null,
            linkTo: null
        });
        await this.copyContent?.(containerId, created.id);
        if (request.index !== undefined) {
            return this.move(actor, created.id, { parentId: request.parentId, index: request.index });
        }
        return created;
    }

    /**
     * Copies a container's CRDT documents. Set once by the app: the content lives in a service this
     * one knows nothing about, and injecting it here keeps the containment rules and the permission
     * checks above in the one place that owns them.
     */
    private copyContent: ((fromId: string, toId: string) => Promise<void>) | undefined;

    onCopyContent(copy: (fromId: string, toId: string) => Promise<void>): void {
        this.copyContent = copy;
    }

    /**
     * Sends a subtree to the trash — or, for the two classes that have no trash, deletes it (ADR 0123).
     *
     * **The document first, then the columns** — the order `move` already keeps, and for the same
     * reason. The columns used to be written first, and a settle of the tree document landing in
     * the gap (the one from this container's own creation, a moment earlier) read a document that
     * did not know about the deletion yet, saw a row that did, and "restored" it: `deletedAt` came
     * back null a millisecond after a 204. Written this way round, a settle in the gap finds the
     * document deleted and the row not, and marks the row — the same thing the SQL below is about
     * to do — so the two directions can only ever agree.
     *
     * ### What a person may not delete, and what a service may
     *
     * A **derived** type is one whose existence is somebody else's decision: a mirrored mail, a wiki
     * page, a section of a document. The shell has always withheld the delete from those rows; the
     * server has not, and the gap was a duplicate the UI cannot make. Trashing a `mail-folder` hides
     * it from the mirror that made it — `iterateChildren` and `by-type` both filter the trash — so the
     * next poll creates a second one while the first sits in the trash for a week, and "restoring" it
     * produces two folders with the same IMAP path.
     *
     * So a **user actor** is refused, and a **service actor** is not: the mirror deleting a message
     * the remote server dropped is the mirror doing its job, and `AclService.resolveService` has
     * already checked that the type is one this plugin owns. The manifest's note that `derived` "is
     * not enforcement" is about *rename*, where the server cannot tell a mirror's write from a
     * person's. Here it can, because {@link Actor} says which is asking.
     *
     * ### Immediate, and what the subject is
     *
     * A type declaring `deletion: "immediate"` — `link`, in the platform's own registry — is deleted
     * outright rather than trashed, because there would be nothing for a trash entry to hold.
     *
     * Both rules are asked of the **subject** of the call and never of what goes with it. A mirrored
     * message cannot be deleted; it goes to the trash without complaint when the account above it
     * does, exactly as the links pointing *into* a deleted subtree do, because a restore has to be
     * able to put back what a delete took.
     *
     * ### A delete with no subject
     *
     * `subject: false` says **nobody pressed anything**: this row is going the way the five hundred
     * children of a deleted folder go, as collateral of something else. It is exactly what a plugin
     * service's delete already is — `deleted_by` stays null, so the row is in nobody's trash listing
     * and the retention sweep still collects it on the same clock as everything else — said by a
     * caller that has a user to act *for* and no person to attribute it to. The projection collecting
     * a part of a page whose text stopped holding it is the one such caller (ADR 0011).
     */
    async remove(actor: Actor, containerId: string, options: RemoveOptions = {}): Promise<void> {
        await this.acl.requireActor(actor, containerId, "edit");
        const row = await this.row(containerId);
        const descriptor = await this.types.describeType(row.type).catch(() => undefined);
        const byUser = typeof actor === "string";

        if (byUser && descriptor?.derived) {
            throw badRequest(
                `A ${row.type} is not yours to delete: ${descriptor.pluginId} decides whether it exists. ` +
                    "Delete what it is mirrored under instead."
            );
        }

        if (byUser && descriptor?.deletion === "immediate") {
            const purged = await this.purgeSubtree(containerId);
            this.log.info({ containerId, type: row.type, purged }, "deleted a container outright");
            return;
        }

        const deletedAt = row.deletedAt ?? new Date();
        await this.tree?.setDeleted(containerId, deletedAt);
        // Cast rather than bound as a Date: a raw `sql` template has no column type to infer from,
        // and the driver will not serialise a bare Date.
        await this.db.execute(sql`
            with recursive subtree as (
                select id from ${containers} where id = ${containerId}
                union all
                select c.id from ${containers} c join subtree on c.parent_id = subtree.id
            )
            update ${containers} set deleted_at = ${deletedAt.toISOString()}::timestamptz, updated_at = now()
            where id in (
                select id from subtree
                -- The links that point into what is being deleted go with it. A link is a second name
                -- for something, and a second name for something in the trash is a row that opens
                -- nothing. They are ordinary rows in the trash themselves, restored below.
                union select id from ${containers} where link_target_id in (select id from subtree)
            ) and deleted_at is null
        `);

        // **The subject, and only the subject.** `deleted_by` is what makes the trash a list of
        // deletes rather than a list of rows: trashing a folder of five hundred things is one entry,
        // and the sweep has one row to walk per delete. A service's delete leaves it null — nobody
        // pressed anything, there is no person's trash for it to appear in, and the sweep collects it
        // on the same clock as everything else.
        await this.db
            .update(containers)
            .set({ deletedBy: byUser && options.subject !== false ? actor : null })
            .where(eq(containers.id, containerId));

        // **A secret is never in the trash** (ADR 0123). A person deleting a mail account means the
        // password too, and a week of "deleted" during which the credential is still sealed on the
        // server is not what they were told. The container comes back if it is restored; the account
        // has to be signed into again, and the dialog says so before any of this runs.
        await this.forgetSecrets(containerId);

        this.emit({ containerId, parentId: row.parentId, change: "deleted" });
    }

    /**
     * Takes a subtree out of the trash. The document first, for the reason {@link remove} gives.
     *
     * **A restore climbs to make a home, and descends only as far as this delete reached** (ADR 0123).
     * Both halves were wrong before, and both were only latent while nothing ever purged.
     *
     * **Down, bounded by the timestamp.** `remove` marks a subtree `and deleted_at is null`, so a
     * child already in the trash keeps its own, earlier stamp; this used to clear the whole subtree
     * unconditionally. Trash a page on Monday, trash its folder on Wednesday, restore the folder on
     * Thursday, and Monday's page came back too — a delete undone by a restore of something else,
     * with nothing anywhere saying it would happen. Only rows stamped with *this* delete come back.
     *
     * **Up, by reparenting rather than by reviving.** This never touched ancestors, so restoring a
     * page whose folder was still in the trash produced a live row under a trashed parent — the exact
     * state `TreeService.refuses` calls "the parent is in the trash", where every peer placement for
     * it is reverted, and which sits inside a region that is on a timer. So a restore whose parent is
     * gone attaches to the nearest **live** ancestor, and to the owner's root if there is none.
     *
     * {@link purgeSubtree}'s rescue is the second half of that and would save such a row anyway.
     * Neither makes the other redundant: the rescue cannot put a restored container back where the
     * person expected it, and the reparent cannot help a live row that something else put under a
     * trashed parent — of which there were 29,937 on the development instance.
     *
     * Reviving the ancestors instead was the other candidate and is worse in a way that matters: an
     * ancestor is a trash *entry*, and clearing it would leave its other five hundred children marked
     * `deleted_at` with no subject left to sweep them — a soft delete with no end, which is the one
     * thing this whole design exists to avoid.
     */
    async restore(actor: Actor, containerId: string): Promise<Container> {
        const permission = await this.acl.requireActor(actor, containerId, "edit");
        const before = await this.row(containerId);
        if (before.deletedAt === null) {
            return toDto(before, permission, await this.hasChildren(containerId));
        }

        // Asked *before* anything is written, so a restore that cannot be placed changes nothing and
        // says what to do instead, rather than half-happening and leaving the tree to the reconciler.
        const home = await this.homeForRestore(before);
        if (home !== null && home !== before.parentId) {
            const parent = await this.row(home);
            await this.types.assertCreatableIn(before.type, parent.type);
        }

        await this.tree?.setDeleted(containerId, null);
        const deletedAt = before.deletedAt.toISOString();
        await this.db.execute(sql`
            with recursive subtree as (
                select id, deleted_at from ${containers} where id = ${containerId}
                union all
                select c.id, c.deleted_at from ${containers} c join subtree on c.parent_id = subtree.id
            ),
            restoring as (
                select id from subtree where deleted_at = ${deletedAt}::timestamptz
            )
            update ${containers} set deleted_at = null, deleted_by = null, updated_at = now()
            where id in (
                select id from restoring
                union select id from ${containers} where link_target_id in (select id from restoring)
            )
        `);

        if (home !== null && home !== before.parentId) {
            this.log.info(
                { containerId, was: before.parentId, now: home },
                "restored a container to the nearest live ancestor; where it was is gone"
            );
            return this.move(actor, containerId, { parentId: home });
        }

        const row = await this.row(containerId);
        this.emit({ containerId, parentId: row.parentId, change: "restored" });
        return toDto(row, permission, await this.hasChildren(containerId));
    }

    /**
     * Where a restored container can actually go: its own parent if that is alive, otherwise the
     * nearest ancestor that is, otherwise the owner's root.
     *
     * `null` for a root, which has no parent and needs no home.
     */
    private async homeForRestore(row: ContainerRow): Promise<string | null> {
        if (row.parentId === null) {
            return null;
        }
        let candidate: string | null = row.parentId;
        const seen = new Set<string>([row.id]);
        while (candidate !== null && !seen.has(candidate)) {
            seen.add(candidate);
            const [ancestor] = await this.db
                .select({ id: containers.id, parentId: containers.parentId, deletedAt: containers.deletedAt })
                .from(containers)
                .where(eq(containers.id, candidate))
                .limit(1);
            if (!ancestor) {
                break;
            }
            if (ancestor.deletedAt === null) {
                return ancestor.id;
            }
            candidate = ancestor.parentId;
        }
        const root = await this.ensureUserRoot(row.ownerId);
        return root.id;
    }

    /**
     * Deletes a subtree for good, and everything the database hangs off it.
     *
     * The one destructive path in this class. Called by {@link remove} for an `immediate` type, and by
     * `TrashService` for a purge and for the retention sweep; there is no other way to remove a
     * container row, which is what makes this the one place to audit.
     *
     * ### Three things the schema will do to a naive `delete`, and the order they force
     *
     * **The tree document never forgets by itself.** `TreeService.reconcile` skips a placement naming
     * a container it has no row for, on purpose, so nothing will ever clean up after this — hence
     * {@link TreeService.forgetMany}, and hence it running **first**. A detach that lands with the
     * delete failing leaves a row that is still trashed and still purgeable next time; a delete that
     * lands with the detach failing leaves a node in every peer's copy of the document for good.
     *
     * **`blob_reference.container_id` cascades and `blob.refcount` does not.** The count is an
     * application-maintained denormalisation, recomputed by `BlobService.settleRefcount` and by
     * nothing else, so a cascade silently drops the reference and leaves the count where it was: no
     * candidate for the orphan collector, ever, and the objects billed forever with nothing left in
     * the database that names their keys. The dereference is therefore in the **same transaction** as
     * the delete — outside it, a failure between the two would let the collector take the bytes of a
     * container that is still restorable.
     *
     * **`parent_id` has no foreign key**, deliberately (the tree document is the authority), so
     * nothing cascades along the tree and the subtree has to be walked here.
     *
     * `link_target_id` *is* `on delete cascade`, so purging a target deletes live links that point at
     * it — possibly in another account's tree. Those are collected up front rather than left to the
     * cascade, so they are detached from **their** documents too and their owners' sidebars hear about
     * it. Embeds (`container_reference`) also cascade, and the embedding document keeps its node: it
     * draws as a missing embed, which is what it is.
     */
    async purgeSubtree(containerId: string): Promise<number> {
        const subject = await this.row(containerId);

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
        const rows = await this.db.execute<{ id: string; parent_id: string | null; live: boolean }>(sql`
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
        if (doomed.length === 0) {
            return 0;
        }

        if (rescued.length > rescueLimit) {
            /*
             * **Beyond a certain size a rescue is not a repair, it is a second accident.** Lifting
             * tens of thousands of containers into somebody's root would take a very long time, write
             * a tree document per row, and leave a sidebar nobody can use — to fix a state that should
             * not exist. The development instance had one such folder with 28,286 live containers
             * under it, left by the end-to-end suite.
             *
             * So: refuse, loudly, by name, and leave everything exactly as it is. The entry stays in
             * the trash and is offered again on the next sweep, which is the right kind of stuck —
             * visible, repeatable, and waiting for somebody to decide what those containers are.
             */
            this.log.error(
                { containerId, live: rescued.length, limit: rescueLimit },
                "refusing to purge: too many live containers are underneath something in the trash"
            );
            return 0;
        }

        if (rescued.length > 0) {
            const home = (await this.homeForRestore(subject)) ?? subject.rootId;
            this.log.warn(
                { containerId, rescued: rescued.length, home },
                "a purge found live containers under something in the trash and moved them out rather than deleting them"
            );
            for (const row of rescued) {
                // One at a time and through the ordinary machinery, so the tree document and the sort
                // keys are written the way any other move writes them. This is a rare path; it does
                // not need to be a fast one.
                await this.move(subject.ownerId, row.id, { parentId: home }).catch((error: unknown) => {
                    this.log.error({ err: error, containerId: row.id }, "could not rescue a live container");
                });
            }
        }

        return this.destroy(doomed);
    }

    /**
     * Destroys rows, with the links that point at them — **the only place a container row is
     * destroyed**, which is what ADR 0103's promise rests on.
     *
     * Its callers decide *which* rows; the difference between them is entirely in that choice, and
     * none of it belongs here. {@link purgeSubtree} descends only through the trash and rescues what
     * is alive underneath; {@link discardChildren} takes a mirror's own children whole. Both then
     * need the same five things done in the same order — the links collected, the tree documents told,
     * the blobs dereferenced, the tombstones written inside the delete's own transaction, and the
     * events emitted afterwards — and a second copy of that list is a second chance to leave one out.
     */
    private async destroy(doomed: { id: string; parent_id: string | null }[]): Promise<number> {
        if (doomed.length === 0) {
            return 0;
        }

        // The links that point at what is going. `link_target_id` is `on delete cascade`, so these
        // would be deleted by the database whether or not they were named here — collecting them is
        // what lets them be detached from **their** documents and announced to their own owners.
        const doomedIds = doomed.map((row) => row.id);
        const links = await this.db
            .select({ id: containers.id, parentId: containers.parentId })
            .from(containers)
            .where(and(inArray(containers.linkTargetId, doomedIds), notInArray(containers.id, doomedIds)));

        const ids = [...doomedIds, ...links.map((link) => link.id)];
        await this.tree?.forgetMany(ids);
        await this.db.transaction(async (tx) => {
            await this.dereferenceBlobs?.(tx, ids);
            // The tombstones are the `container_removed` trigger's, in this same transaction (ADR 0103,
            // `drizzle/0011_every_hard_delete_leaves_a_tombstone.sql`): a copy that has read the
            // removals up to `rev` has been told about every container that has ever gone.
            await tx.delete(containers).where(inArray(containers.id, ids));
        });

        for (const row of doomed) {
            this.emit({ containerId: row.id, parentId: row.parent_id, change: "deleted" });
        }
        for (const link of links) {
            this.emit({ containerId: link.id, parentId: link.parentId, change: "deleted" });
        }
        return ids.length;
    }

    /**
     * Drops every child of `parentId` whose type a mirror named, with everything beneath it, without
     * the trash (ADR 0069).
     *
     * **Why a mirror may destroy rather than delete.** A soft delete is an offer to change your mind,
     * and nobody can change their mind about this: the rows are a copy of somebody else's system, the
     * mirror is about to write the same conversation again, and a week of retention would be a second
     * copy of a room sitting in a trash listing nobody asked to be shown. Eight thousand of them, for
     * one room, on the instance this was written for.
     *
     * **Whole, not down to the trash line.** `purgeSubtree` stops at anything still alive underneath,
     * because there it is deleting a region somebody trashed and a live descendant is somebody else's.
     * Here the subtree *is* the mirror's — a message's uploads are the message's — so the walk goes
     * all the way down. That is also why this is not `purgeSubtree` with a flag: they disagree about
     * the one question that matters, and a flag would let a caller ask for the wrong answer.
     *
     * Bounded by the types the calling service's plugin declared, and by `edit` on the parent.
     */
    async discardChildren(actor: ServiceActor, parentId: string, types: string[]): Promise<number> {
        for (const type of types) {
            this.acl.requireServiceType(actor.service, type);
        }
        await this.acl.requireActor(actor, parentId, "edit");

        const seeds = await this.db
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
            const below = await this.db
                .select({ id: containers.id, parentId: containers.parentId })
                .from(containers)
                .where(sql`${containers.parentId} = any(${sql.param(frontier)})`);
            doomed.push(...below.map((row) => ({ id: row.id, parent_id: row.parentId })));
            frontier = below.map((row) => row.id);
        }
        if (frontier.length > 0) {
            this.log.error(
                { parentId, types },
                "refusing to discard: the children are nested deeper than the walk goes"
            );
            throw badRequest("Those children are nested too deeply to discard");
        }

        const discarded = await this.destroy(doomed);
        if (discarded > 0) {
            this.log.info(
                { parentId, types, discarded },
                "a mirror discarded the children it is about to import again"
            );
        }
        return discarded;
    }

    /** Destroys the credentials held anywhere under a container. See {@link SecretStore.forget}. */
    private async forgetSecrets(containerId: string): Promise<void> {
        if (!this.secrets) {
            return;
        }
        const rows = await this.db.execute<{ id: string }>(sql`
            with recursive subtree as (
                select id from ${containers} where id = ${containerId}
                union all
                select c.id from ${containers} c join subtree on c.parent_id = subtree.id
            )
            select id from subtree
        `);
        const forgotten = await this.secrets.forget(rows.map((row) => row.id));
        if (forgotten > 0) {
            this.log.info({ containerId, forgotten }, "destroyed the credentials of a container being deleted");
        }
    }

    /** The keyset cursor, which must be a child of the page being listed. See {@link children}. */
    /**
     * Where the cursor row sits in this order, as a term the keyset comparison can hold.
     *
     * SQL rather than a bare value, and the two timestamps carry a `::timestamptz` of their own. A
     * row constructor gives the driver no column to infer a parameter's type from, so a `Date` handed
     * to it went out as an untyped bind and the connection refused it — `ERR_INVALID_ARG_TYPE`, at
     * the socket, with a query that reads perfectly. The cast is what says which of the two it is.
     */
    private async cursorValue(row: ContainerRow, sort: ChildrenSort): Promise<SQL> {
        switch (sort) {
            case "title":
                return sql`${await this.shownTitle(row)}`;
            case "updated":
                return sql`${shownCursorValue(row, "updated")}::timestamptz`;
            case "created":
                return sql`${shownCursorValue(row, "created")}::timestamptz`;
            case "tree":
                return sql`${row.sortKey}`;
        }
    }

    /**
     * A listing's filter: what the row's type declared in `filter_text` — the title and the fields the
     * manifest names (a mail's sender and recipients) — or, for a row with none, the title a reader
     * sees, which for a link is its target's (§2.3).
     *
     * **Two halves of a `union`, each limited to a page, and that is the whole of the speed.** The
     * first is answered by the trigram index on `filter_text` (`container_filter_text_trgm_idx`): a
     * "contains" match cannot use any other kind, and without one a filter reads every row of the
     * folder — 89 ms for a folder of 50,000 mails measured against 17 ms with it, on 400,000 rows. The
     * second is the old title match, over the rows the index leaves out. Written as one predicate
     * with an `or`, the planner can use no index for either half and scans the folder; written as a
     * `union` without the inner limits, a common word fetches every match twice (96 ms against 47).
     *
     * The halves carry the listing's own conditions — parent, cursor, type — and order, so each is a
     * page of the answer, and the outer query orders the two pages together. Inside them `container`
     * is the inner table, which is what makes `conditions` and `order` mean the same thing there.
     */
    private filterMatches(query: string, conditions: SQL[], order: SQL, ascending: boolean, limit: number): SQL {
        const pattern = likePattern(query);
        const direction = ascending ? sql`asc` : sql`desc`;
        const half = (match: SQL): SQL =>
            sql`(select ${containers.id} from ${containers} where ${and(...conditions, match)}
                 order by ${order} ${direction}, ${containers.id} ${direction} limit ${limit})`;
        return sql`${containers.id} in (
            ${half(sql`${containers.filterText} ilike ${pattern} escape '\\'`)}
            union all
            ${half(sql`${containers.filterText} is null and ${displayedTitle()} ilike ${pattern} escape '\\'`)}
        )`;
    }

    /** A row's title as a listing shows it: a link's is its target's (§2.3). See {@link displayedTitle}. */
    private async shownTitle(row: ContainerRow): Promise<string> {
        if (row.linkTargetId === null) {
            return row.title;
        }
        const [target] = await this.db
            .select({ title: containers.title })
            .from(containers)
            .where(eq(containers.id, row.linkTargetId))
            .limit(1);
        return target?.title ?? "";
    }

    private async cursorRow(parentId: string, cursorId: string): Promise<ContainerRow> {
        const [row] = await this.db
            .select()
            .from(containers)
            .where(and(eq(containers.id, cursorId), eq(containers.parentId, parentId)))
            .limit(1);
        if (!row) {
            throw badRequest("That cursor does not belong to this listing");
        }
        return row;
    }

    async row(containerId: string): Promise<ContainerRow> {
        const [row] = await this.db.select().from(containers).where(eq(containers.id, containerId)).limit(1);
        if (!row) {
            throw notFound("No such container");
        }
        return row;
    }

    /**
     * {@link row}, for many at once. An id that names no row is simply absent from the map.
     *
     * No ACL: this is the same unguarded read {@link row} is, and every caller guards before it asks.
     * It exists because a batched route that reads its rows one at a time has not batched anything —
     * `GET /api/containers/texts` was a hundred of these, in series, before it produced a character.
     */
    async rows(containerIds: readonly string[]): Promise<Map<string, ContainerRow>> {
        if (containerIds.length === 0) {
            return new Map();
        }
        const found = await this.db
            .select()
            .from(containers)
            .where(inArray(containers.id, [...new Set(containerIds)]));
        return new Map(found.map((row) => [row.id, row]));
    }

    emit(event: ContainerChangeEvent): void {
        for (const listener of this.listeners) {
            try {
                listener(event);
            } catch (error) {
                // One listener throwing must not stop the others, and must never fail the mutation
                // that produced the event — it has already been committed by the time we are here.
                this.log.error({ err: error, event }, "a container change listener failed");
            }
        }
    }

    // --- internals ---------------------------------------------------------------------------------

    /**
     * Whether a container has any live child. Every response that carries a container answers this
     * truthfully — a DTO that always claimed `false` outside the children listing forced the sidebar
     * to guess about its expander.
     */
    private async hasChildren(containerId: string): Promise<boolean> {
        return (await this.childCounts([containerId])).get(containerId) ?? false;
    }

    private async childCounts(parentIds: readonly string[]): Promise<Map<string, boolean>> {
        return childCounts(this.db, parentIds);
    }

    /**
     * The sort key a row about to be inserted should carry, placing its node in the tree document on
     * the way (ADR 0003).
     *
     * Public because one caller inserts its own rows: a chat message's document has an id derived
     * from the chat and the node, so that two servers reconciling one conversation cannot both make
     * one and the insert itself is the claim (ADR 0009). It still has to be *placed* — a row nothing
     * placed is a container the tree document has never heard of, and the next create underneath it
     * pays for that as a whole-region rebuild.
     */
    async placeOnInsert(containerId: string, parentId: string): Promise<string> {
        return this.tree ? await this.tree.place(containerId, parentId) : await this.appendKey(parentId);
    }

    private async appendKey(parentId: string): Promise<string> {
        const [last] = await this.db
            .select({ sortKey: containers.sortKey })
            .from(containers)
            .where(eq(containers.parentId, parentId))
            .orderBy(sql`${containers.sortKey} desc`)
            .limit(1);
        return appendAfter(last?.sortKey ?? null);
    }

    /** The fractional key for dropping a container at `index` among a parent's children. */
    private async positionKey(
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
}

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

/** A container row as the wire's `Container`, with the caller's permission and whether it has children. */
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
        deletedAt: row.deletedAt?.toISOString() ?? null
    };
}

/**
 * An ISO instant from the wire as a `Date`, and null for null.
 *
 * The schema has already refused anything that is not an instant, so this is a conversion and not a
 * check — drizzle wants a `Date` for a `timestamptz` and a string would go out as an untyped bind.
 */
function asInstant(value: string | null | undefined): Date | null {
    return value === null || value === undefined ? null : new Date(value);
}
