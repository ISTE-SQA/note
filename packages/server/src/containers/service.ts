import { appendAfter } from "@note/container-model";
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
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Actor, ServiceActor } from "../auth/principal.js";
import type { Database, Queryable, Transaction } from "../db/index.js";
import { containers, type ContainerRow } from "../db/schema.js";
import { badRequest, conflict, forbidden, notFound } from "../http/errors.js";
import type { Logger } from "../logger.js";
import type { AclService } from "./acl.js";
import type { ContentWriter } from "./content.js";
import type { TreeService } from "./tree.js";
import type { ContainerTypeRegistry } from "./registry.js";
import { splitSecrets, type SecretStore } from "./secrets.js";
import {
    assertContentWritable,
    assertIdUnused,
    assertServiceMayCreateIn,
    firstDocument,
    writeFirstContent
} from "./service/creation.js";
import { assertMayConfigure, forgetSecrets, writeSecrets } from "./service/credentials.js";
import { assertMayWriteConfig } from "./service/mirror-config.js";
import {
    announceDestroyedWithin,
    destroyRows,
    destroyWithin,
    type Demolition,
    discardedRegion,
    purgeRegion,
    type DoomedNotifications,
    type DoomedRow
} from "./service/demolition.js";
import { asInstant, childCounts, toDto } from "./service/dto.js";
import { childConditions, linkReach, matchedWithinReach, sortExpression } from "./service/listing.js";
import { appendKey, assertNotInOwnSubtree, positionKey, rerootSubtree } from "./service/placement.js";
import { restoreSubtree, trashSubtree } from "./service/trashing.js";

/**
 * Container CRUD and the containment tree.
 *
 * Every method takes the acting {@link Actor} — a user id, or a plugin service — and resolves
 * permissions through {@link AclService} — there is no "trusted" entry point that skips the guard,
 * because the moment one exists everything drifts towards using it. Which of the two rules applies is
 * decided inside the guard, so the methods below are one code path rather than two.
 */

/** The one type that points somewhere else instead of holding something. See {@link linkTarget}. */
const linkType = "link";

/**
 * How many live containers a purge will lift out of the way before refusing to run at all.
 *
 * A delete marks its whole subtree, so finding anything alive under one is already an anomaly and a
 * handful of them is a thing to repair quietly. A vast number of them is a thing to be told about:
 * see {@link ContainerService.purgeSubtree}.
 */
const rescueLimit = 50;

export interface ContainerChangeEvent {
    containerId: string;
    parentId: string | null;
    change: "created" | "updated" | "moved" | "deleted" | "restored" | "aclChanged";
    /**
     * Set when the event is not a person's action of its own, for the one consumer that counts
     * actions — the workflow triggers (`WorkflowSubscriptions.onContainerChanged`), where one action
     * starts one run. Every other listener reads the event as the change it names: a reader still
     * needs the row pushed.
     *
     * - `reorder`: only the row's place among the same siblings changed — a drag within a folder, or
     *   a page's settle re-keying its embeds. Not a change to the container.
     * - `restore`: the move a re-homing restore makes before the `restored` that is the action.
     * - `collateral`: a link or a granted row a trash or restore marked along with its subject.
     */
    incidental?: "reorder" | "restore" | "collateral";
}

export interface RemoveOptions {
    /**
     * Whether this delete is a person's, and therefore an entry in their trash. Default `true`.
     * See {@link ContainerService.remove}.
     */
    subject?: boolean;
}

/**
 * The collaborators a {@link ContainerService} is given after construction, held in one object so the
 * modules it delegates to read each one at the moment they use it.
 */
export interface ServiceAttachments {
    /**
     * The tree documents (ADR 0003). Attached rather than injected because the tree service needs the
     * CRDT service and the sync hub, and both are built after this one — and because the unit suites
     * that exercise containment on its own have no CRDT service to give it.
     *
     * With one attached, the document decides where a container sits and the columns are written from
     * it. Without one, the columns decide, which is what they did before ADR 0003 and is still correct
     * for a single writer; the app always attaches one, so a running server is never in that state.
     */
    tree: TreeService | undefined;

    /**
     * How {@link ContainerService.purgeSubtree} drops the blob references of what it is about to delete.
     *
     * Attached rather than injected for the same reason as the tree: `BlobService` is built after
     * this one and needs the ACL guard this one shares. Absent — the unit suites — a purge still
     * deletes the rows, and the reference rows go with them by cascade; the count they leave behind
     * is the reason a running server always attaches this.
     */
    dereferenceBlobs: ((tx: Queryable, containerIds: readonly string[]) => Promise<number>) | undefined;

    /**
     * What writes a new container's markdown when the request carries it (`content`). Attached for the
     * same reason as the tree: the writer publishes through the sync hub, which is built after this.
     * Absent — the unit suites — a create that asks for content is refused rather than made blank.
     */
    content: ContentWriter | undefined;

    /**
     * Who is told when a destroyed container takes notifications with it (see `DoomedNotifications`).
     * Attached for the reason the others are — the notification service is built after this one —
     * and absent in the unit suites, where nothing is listening for them anyway.
     */
    notifications: DoomedNotifications | undefined;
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

    /** The collaborators attached after construction; see {@link ServiceAttachments}. */
    private readonly attached: ServiceAttachments = {
        tree: undefined,
        dereferenceBlobs: undefined,
        content: undefined,
        notifications: undefined
    };

    attachTree(tree: TreeService): void {
        this.attached.tree = tree;
    }

    attachContent(content: ContentWriter): void {
        this.attached.content = content;
    }

    /** Attaches the notification service a destroying delete reports to; see `DoomedNotifications`. */
    attachNotifications(notifications: DoomedNotifications): void {
        this.attached.notifications = notifications;
    }

    attachBlobDereference(dereference: (tx: Queryable, containerIds: readonly string[]) => Promise<number>): void {
        this.attached.dereferenceBlobs = dereference;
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
        // Only a title ordering reads through links, so only it asks which targets this reader may read.
        const reach = sort === "title" ? await linkReach(this.db, this.acl, actor, parentId) : undefined;
        const order = sortExpression(sort, reach);
        const conditions = await childConditions(this.db, parentId, options, sort, order, ascending, reach);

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
        // sidebar must not leak the existence of siblings, only embeds do that deliberately.
        const readable = page.filter((row) => permissions.has(row.id));
        const visible = options.query ? await matchedWithinReach(this.acl, actor, readable, options.query) : readable;
        const childCounts = await this.childCounts(visible.map((row) => row.id));

        return {
            items: visible.map((row) => toDto(row, permissions.get(row.id)!, childCounts.get(row.id) ?? false)),
            nextCursor: rows.length > options.limit ? (page[page.length - 1]?.id ?? null) : null
        };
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
        await assertServiceMayCreateIn(this.acl, actor, parent.id, descriptor.type);
        await assertMayWriteConfig(this.types, actor, parent.ownerId, descriptor, request.config, "create");
        const linkTargetId = await this.linkTarget(actor, request, descriptor.type);
        // Asked before anything is written, so a text that cannot go in is a refusal, not a blank row.
        const content = request.content;
        await assertContentWritable(this.attached, content, descriptor.type);
        const seed = firstDocument(this.attached, actor, descriptor, request);

        /*
         * **A container belongs to whoever owns the tree it is in** — always the parent's owner, for a
         * person and for a plugin service alike.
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
            await assertIdUnused(this.db, request.id);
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

        await writeSecrets(this.secrets, id, descriptor.pluginId, secrets);
        try {
            await writeFirstContent(this.attached, actor, id, content, seed);
        } finally {
            // Announced even when the text failed: the row exists either way, and a tree that was
            // never told about it would be wrong about more than one message.
            this.emit({ containerId: id, parentId: parent.id, change: "created" });
        }
        return toDto(created!, permission);
    }

    async update(actor: Actor, containerId: string, patch: UpdateContainerRequest): Promise<Container> {
        const permission = await this.acl.requireActor(actor, containerId, "edit");
        // Reconfiguring an account goes through the same split as creating one, so a password cannot
        // reach `config` by the back door of an edit.
        let config = patch.config;
        if (patch.config !== undefined) {
            const existing = await this.row(containerId);
            const descriptor = await this.types.describeType(existing.type);
            assertMayConfigure(actor, existing, descriptor.secrets);
            // A mirror's locator is the owner's and the mirror's, as an account's address is (H4).
            await assertMayWriteConfig(this.types, actor, existing.ownerId, descriptor, patch.config, "update");
            const split = splitSecrets(patch.config, descriptor.secrets);
            config = split.config;
            await writeSecrets(this.secrets, containerId, descriptor.pluginId, split.secrets);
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

    /** {@link assertMayConfigure}, for the route that writes a credential on its own. */
    async requireMayConfigure(actor: Actor, containerId: string): Promise<void> {
        const row = await this.row(containerId);
        const descriptor = await this.types.describeType(row.type);
        assertMayConfigure(actor, row, descriptor.secrets);
    }

    /**
     * Validates the target of a link, and refuses one anywhere else.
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
     *
     * `within` names the action this move is a step of, when it is one (a re-homing {@link restore});
     * the `moved` event then says so, as a move under the same parent says it is a reorder
     * (`ContainerChangeEvent.incidental`).
     */
    async move(
        actor: Actor,
        containerId: string,
        request: MoveContainerRequest,
        within?: "restore"
    ): Promise<Container> {
        const permission = await this.acl.requireActor(actor, containerId, "edit");
        if (request.parentId === null) {
            throw badRequest("A container cannot be moved to the top level");
        }
        await this.acl.requireActor(actor, request.parentId, "edit");
        await this.assertMayReparent(containerId, request.parentId);
        // Warmed before the transaction opens: the type map is read inside it, and a cold cache would
        // have the transaction waiting on a second connection from the same pool.
        await this.types.ready();

        // Held from the document to the columns, so a tree settle in between leaves it alone (`TreeService.hold`).
        const moved = await this.holdingTree(containerId, () =>
            this.db.transaction(async (tx) => {
                const { container, parent } = await this.moveEnds(tx, containerId, request.parentId!);

                // The document first: it is what decides where the container ends up, and a move it
                // refuses (because it would swallow the mover) must not reach the columns. If the
                // transaction below then fails, the reconciler brings SQL back to what the document says
                // — which is the right direction for the two to disagree in.
                const sortKey = this.attached.tree
                    ? await this.attached.tree.relocate(containerId, parent.id, request.index)
                    : await positionKey(tx, parent.id, request.index, container.id);
                const [row] = await tx
                    .update(containers)
                    .set({ parentId: parent.id, rootId: parent.rootId, sortKey, updatedAt: new Date() })
                    .where(eq(containers.id, containerId))
                    .returning();

                // The subtree follows its new root, otherwise subtree queries would answer wrongly.
                if (row!.rootId !== container.rootId) {
                    await rerootSubtree(tx, containerId, row!.rootId);
                }
                return { ...row!, from: container.parentId };
            })
        );

        const incidental = within ?? (moved.from === moved.parentId ? "reorder" : undefined);
        this.emit({ containerId, parentId: moved.parentId, change: "moved", ...(incidental && { incidental }) });
        return toDto(moved, permission, await this.hasChildren(containerId));
    }

    /**
     * The container a move takes and the parent it goes under, read inside the move's transaction,
     * after every check a move must pass: both exist, the parent is not the container, not in the
     * trash, not inside the container, and may hold its type.
     */
    private async moveEnds(
        tx: Transaction,
        containerId: string,
        parentId: string
    ): Promise<{ container: typeof containers.$inferSelect; parent: typeof containers.$inferSelect }> {
        const [container] = await tx.select().from(containers).where(eq(containers.id, containerId)).limit(1);
        if (!container) {
            throw notFound("No such container");
        }
        const [parent] = await tx.select().from(containers).where(eq(containers.id, parentId)).limit(1);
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
        await assertNotInOwnSubtree(tx, container.id, parent.id);

        await this.types.assertCreatableIn(container.type, parent.type);
        return { container, parent };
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
         * the mouse comes up, so this is the backstop rather than the message anybody reads.
         */
        if (parent.ownerId !== container.ownerId) {
            throw forbidden("A container cannot be moved into somebody else's tree. Make a link instead.");
        }
    }

    /**
     * Duplicates a container — the sidebar's copy-and-paste.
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
        // A type nothing registers any more (its plugin uninstalled) has no rule to keep the row, so it
        // may go; a registry that could not be read is not that, and the delete waits for it.
        const descriptor = (await this.types.knownTypes()).find((known) => known.type === row.type);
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
        // The subtree and the links into it; what comes back is what a reader of the subject alone
        // would never hear about (see `service/trashing.ts`). Held from the document to the columns.
        const collateral = await this.holdingTree(containerId, async () => {
            await this.attached.tree?.setDeleted(containerId, deletedAt);
            return trashSubtree(this.db, this.log, containerId, deletedAt);
        });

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
        await forgetSecrets(this.db, this.log, this.secrets, containerId);

        this.emit({ containerId, parentId: row.parentId, change: "deleted" });
        this.emitAll(collateral);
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

        const stamp = before.deletedAt;
        const collateral = await this.holdingTree(containerId, async () => {
            await this.attached.tree?.setDeleted(containerId, null);
            return restoreSubtree(this.db, this.log, containerId, stamp);
        });

        if (home !== null && home !== before.parentId) {
            this.log.info(
                { containerId, was: before.parentId, now: home },
                "restored a container to the nearest live ancestor; where it was is gone"
            );
            // The move announces `moved`, which is what re-checks who may read the subtree under its
            // new parent; `restored` after it is what says it came back — a workflow under it is
            // subscribed again only on that word (`Workflows.onContainerChanged`). The `moved` says it
            // is a step of the restore, so a workflow trigger fires once, on `restored`.
            const moved = await this.move(actor, containerId, { parentId: home }, "restore");
            this.emit({ containerId, parentId: home, change: "restored" });
            this.emitAll(collateral);
            return moved;
        }

        const row = await this.row(containerId);
        this.emit({ containerId, parentId: row.parentId, change: "restored" });
        this.emitAll(collateral);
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
     * application-maintained denormalisation, recomputed by `BlobLedger.settleRefcount` and by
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
        const { doomed, rescued } = await purgeRegion(this.db, containerId);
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

    /** Destroys rows through {@link destroyRows}, with this service's database, attachments and events. */
    private async destroy(doomed: DoomedRow[]): Promise<number> {
        return destroyRows(this.destroyContext(), doomed);
    }

    /**
     * Destroys rows inside the caller's transaction — the sections and code blocks a document's settle
     * removes (`DocumentProjection`) — with everything a destroy does inside one: the links into them,
     * the blobs, the notifications (see `destroyWithin`). The caller detaches the rows from the tree
     * document and announces them, and hands the answer to {@link announceDestroyed} once committed.
     */
    async destroyWithin(tx: Transaction, ids: readonly string[]): Promise<Demolition> {
        return destroyWithin(tx, this.attached, ids);
    }

    /** Says what a {@link destroyWithin} left to say, once the caller's transaction has committed. */
    async announceDestroyed(demolition: Demolition): Promise<void> {
        return announceDestroyedWithin(this.destroyContext(), demolition);
    }

    /** What the demolition module needs of this service: its database, attachments and events. */
    private destroyContext(): Parameters<typeof destroyRows>[0] {
        return { db: this.db, log: this.log, attached: this.attached, emit: this.emit.bind(this) };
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

        const doomed = await discardedRegion(this.db, this.log, parentId, types);

        const discarded = await this.destroy(doomed);
        if (discarded > 0) {
            this.log.info(
                { parentId, types, discarded },
                "a mirror discarded the children it is about to import again"
            );
        }
        return discarded;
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

    /** {@link emit}, for each of a list of events in order. */
    private emitAll(events: readonly ContainerChangeEvent[]): void {
        for (const event of events) {
            this.emit(event);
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
    /**
     * Runs a write that puts a container's place or trash state into the tree document and then into
     * the columns, with the container held against a tree settle landing in between
     * (`TreeService.hold`). Without a tree attached (the unit suites) it simply runs.
     */
    private async holdingTree<T>(containerId: string, write: () => Promise<T>): Promise<T> {
        return this.attached.tree ? this.attached.tree.hold(containerId, write) : write();
    }

    async placeOnInsert(containerId: string, parentId: string): Promise<string> {
        return this.attached.tree
            ? await this.attached.tree.place(containerId, parentId)
            : await appendKey(this.db, parentId);
    }
}
