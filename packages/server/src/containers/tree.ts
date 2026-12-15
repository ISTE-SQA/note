import { ContainerTree, unorderedSortKey, type ContainerPlacement } from "@note/container-model";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Database } from "../db/index.js";
import { containers } from "../db/schema.js";
import type { CrdtService } from "../crdt/service.js";
import { badRequest } from "../http/errors.js";
import type { Logger } from "../logger.js";
import type { ContainerTypeRegistry } from "./registry.js";
import type { ContainerChangeEvent } from "./service.js";
import { restoreSubtree, trashSubtree } from "./service/trashing.js";
import { closesCycle, rootedPlacements } from "./tree/guards.js";
import { childrenByParent, readRegion, type RegionRow } from "./tree/region.js";

/**
 * The containment tree, as the thing that decides it (ADR 0003).
 *
 * `container.parent_id` and `container.sort_key` are still columns and are still what the sidebar,
 * every ACL walk and every subtree query read — they were always described as denormalisations, and
 * this is the service that finally makes that true. Every structural change now happens in a Loro
 * movable tree first; the columns are written from what the document says afterwards.
 *
 * ### One document per root
 *
 * A tree document is named after a **root** — a container with no parent — and holds exactly the
 * containers under it. That is what makes it safe to hand to a client: grants inherit all the way
 * down and nothing breaks the chain (ADR 0112), so everything in one document is governed by one set
 * of grants, and subscribing is one permission question about one container, answered by the one
 * guard.
 *
 * ### Which direction is authoritative, and when
 *
 * - A change the **server** makes (a REST create, move, delete or restore) writes the document and
 *   then the columns, in that order, in {@link place}, {@link relocate} and {@link setDeleted}.
 * - A change a **peer** makes arrives as a CRDT update on the sync channel; {@link reconcile} runs on
 *   settle and writes the columns from the document. It never writes back into the document, so the
 *   two directions cannot chase each other.
 * - {@link rebuild} is the third direction, columns to document, and is the repair: it runs when a
 *   document turns out to be missing what SQL knows about.
 */

/**
 * How many placements one `update ... from (values ...)` carries in {@link TreeService.rebuild}.
 *
 * Large enough that an ordinary region is one or two statements, small enough that the parameter
 * list stays well inside what the driver and Postgres will take (three parameters per row).
 */
const rebuildBatch = 2_000;

/** What one {@link TreeService.reconcile} carries from placement to placement. */
interface ReconcileState {
    docId: string;
    /** The region's rows, kept current as placements are written, so each step sees the one before. */
    rows: Map<string, RegionRow>;
    /** The containers whose placement climbs to the document's root (`rootedPlacements`). */
    rooted: Set<string>;
    changes: ContainerChangeEvent[];
    /** Placements the document has to be talked out of, and what to put back. */
    reverts: { containerId: string; parentId: string }[];
    /** Nodes naming a container that exists and is somebody else's region's business. */
    strays: Set<string>;
    /** Placements that would close a cycle in the columns as they stood when they were reached. */
    cyclic: ContainerPlacement[];
}

/** A create waiting for its tree document — see `TreeService.place`. */
interface QueuedPlacement {
    containerId: string;
    parentId: string;
    index: number | undefined;
    resolve: (sortKey: string) => void;
    reject: (error: unknown) => void;
}

export interface TreeDeps {
    db: Database;
    crdt: CrdtService;
    /** For the containment rule a peer's move is held to, exactly as a REST move is. */
    types: ContainerTypeRegistry;
    log: Logger;
    /** Where an update the server itself made goes, so open sockets see it. Wired by the app. */
    publish: (containerId: string, payload: Uint8Array) => void;
}

/** Keeps the containment tree's Loro documents and the `parent_id` / `sort_key` columns in step. */
export class TreeService {
    constructor(private readonly deps: TreeDeps) {}

    /**
     * The document a container's **node** lives in: the root of the tree its parent is in.
     *
     * Asked about the parent rather than about the container so that a root answers `undefined` — its
     * own placement is held by nothing but SQL, because there is nothing above it to place it among.
     */
    async documentOf(containerId: string): Promise<string | undefined> {
        const [row] = await this.deps.db
            .select({ parentId: containers.parentId, rootId: containers.rootId })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        if (!row || row.parentId === null) {
            return undefined;
        }
        // A container and its parent are in the same tree, so this container's own root is the
        // document its node lives in.
        return row.rootId;
    }

    /**
     * The root of the tree this container is in — the document everything in that tree shares.
     *
     * One document per root, and a root is a container with no parent (ADR 0003, as ADR 0112 left
     * it): grants inherit all the way down and nothing breaks the chain, so every container a root
     * governs is one the same grants govern, which is what makes handing the whole document to a
     * subscriber a single permission question.
     *
     * `root_id` is the denormalisation that answers it in one indexed lookup rather than a climb —
     * `ContainerService.move` rewrites it for the subtree it moves, which is the only way it changes.
     */
    private async rootOf(containerId: string): Promise<string> {
        const [row] = await this.deps.db
            .select({ rootId: containers.rootId })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        return row?.rootId ?? containerId;
    }

    /**
     * Records a container's arrival under a parent and answers with the sort key SQL should store.
     *
     * Called by `ContainerService.create` **before** the row is inserted, so that the row is written
     * once, already agreeing with the document. A node whose row then fails to appear is a node the
     * reconciler skips and the next {@link rebuild} removes; the reverse — a row nothing placed —
     * would be a container the sidebar shows in a position no peer can agree with.
     */
    async place(containerId: string, parentId: string, index?: number): Promise<string> {
        const docId = await this.rootOf(parentId);
        // Deliberately *not* checked for existence first. Building a `ContainerTree` indexes every
        // node in the document — 118ms over a thirteen-thousand-node one — and asking "is the root
        // node there" that way made every create pay for the size of the whole tree. The answer
        // it protected against is the same one {@link placing} already recovers from: a parent the
        // document does not know is caught, rebuilt and retried there.
        return new Promise((resolve, reject) => {
            const queued = this.queued.get(docId) ?? [];
            queued.push({ containerId, parentId, index, resolve, reject });
            this.queued.set(docId, queued);
            if (!this.draining.has(docId)) {
                void this.drain(docId);
            }
        });
    }

    /**
     * **Placements that arrive while a tree document is being written go in together** (ADR 0223).
     *
     * Every create in a tree takes that tree's document lock twice — once to catch up with the log,
     * once to write and append to it — and each hold is a database round trip. A paste of thirteen
     * tables is thirteen creates under one root, so they queued behind each other and the last waited
     * 370 ms for the twelve before it. Now the first goes alone, everything that arrives while it is
     * being written waits, and that whole queue is one catch-up, one write and one log entry.
     */
    private readonly queued = new Map<string, QueuedPlacement[]>();

    /** Containers a server write is between the document and the columns for, and how many writes deep. */
    private readonly held = new Map<string, number>();
    /** A held container a settle left alone, and the document to settle again once it is let go. */
    private readonly deferred = new Map<string, string>();

    /**
     * Runs `write` — a server write that puts a container's place or trash state into the document and
     * then into the columns ({@link relocate}, {@link setDeleted}) — with the container **held**.
     *
     * The document goes first on purpose (see the class comment), so a settle landing between the two
     * halves finds them disagreeing, and {@link reconcile} believed the document: it wrote what the
     * server was about to write, and announced it too. A restore was then two `restored` events and
     * two workflow runs, a move two `moved`. A held container is left alone by the settle, which runs
     * once more when the write lets go of it, finding the two agreeing. Per process: a settle on another
     * instance can still land in between, and then costs an event twice, never a wrong row.
     */
    async hold<T>(containerId: string, write: () => Promise<T>): Promise<T> {
        this.held.set(containerId, (this.held.get(containerId) ?? 0) + 1);
        try {
            return await write();
        } finally {
            const left = this.held.get(containerId)! - 1;
            if (left > 0) {
                this.held.set(containerId, left);
            } else {
                this.held.delete(containerId);
                this.settleDeferred(containerId);
            }
        }
    }

    /** The settle {@link reconcile} put off for a container {@link hold} has just let go of, if any. */
    private settleDeferred(containerId: string): void {
        const docId = this.deferred.get(containerId);
        if (docId === undefined) {
            return;
        }
        this.deferred.delete(containerId);
        this.deps.crdt.settleNow(docId, "tree").catch((error: unknown) => {
            this.deps.log.warn({ err: error, docId }, "could not settle a tree document after a write let go");
        });
    }
    private readonly draining = new Set<string>();

    private async drain(docId: string): Promise<void> {
        this.draining.add(docId);
        try {
            for (let batch = this.queued.get(docId); batch?.length; batch = this.queued.get(docId)) {
                this.queued.delete(docId);
                await this.placeAll(docId, batch);
            }
        } finally {
            this.draining.delete(docId);
        }
    }

    private async placeAll(docId: string, batch: QueuedPlacement[]): Promise<void> {
        const settle = (one: QueuedPlacement): Promise<void> =>
            this.placing(docId, one.containerId, one.parentId, one.index).then(one.resolve, one.reject);
        if (batch.length === 1) {
            return settle(batch[0]!);
        }
        let placed: (string | undefined)[];
        try {
            placed = await this.write(docId, (tree) => {
                const refused = new Set<number>();
                for (const [position, one] of batch.entries()) {
                    try {
                        tree.place(one.containerId, one.parentId, this.loroIndex(tree, one.parentId, one.index));
                    } catch {
                        refused.add(position);
                    }
                }
                // Read after all of them are in, so each answer is the key the document ended on.
                return batch.map((one, position) =>
                    refused.has(position) ? undefined : (tree.placementOf(one.containerId)?.sortKey ?? unorderedSortKey)
                );
            });
        } catch (error) {
            for (const one of batch) {
                one.reject(error);
            }
            return;
        }
        for (const [position, one] of batch.entries()) {
            const sortKey = placed[position];
            if (sortKey === undefined) {
                // One at a time, through the path that repairs a document missing the parent and
                // that says why a placement was refused.
                await settle(one);
            } else {
                one.resolve(sortKey);
            }
        }
    }

    /**
     * Moves a container that already exists. Within one document this is a tree move and merges as
     * one; across two it is a detach and a re-place, with the subtree rebuilt on the far side.
     *
     * Two documents can only differ when the two containers are in different trees, which
     * `ContainerService.assertMayReparent` refuses outright (ADR 0112) — so the far branch is the
     * mechanism rather than a case a caller can reach today.
     */
    async relocate(containerId: string, newParentId: string, index?: number): Promise<string> {
        const fromDoc = await this.documentOf(containerId);
        const toDoc = await this.rootOf(newParentId);

        if (fromDoc !== undefined && fromDoc !== toDoc) {
            await this.write(fromDoc, (tree) => {
                tree.detach(containerId);
                return undefined;
            });
        }

        const sortKey = await this.placing(toDoc, containerId, newParentId, index);

        if (fromDoc !== undefined && fromDoc !== toDoc) {
            // The subtree came with it, and none of it is in the new document yet.
            await this.rebuild(toDoc);
        }
        return sortKey;
    }

    /** Puts a container in the trash, or takes it out, as far as the document is concerned. */
    async setDeleted(containerId: string, deletedAt: Date | null): Promise<void> {
        const docId = await this.documentOf(containerId);
        if (docId === undefined) {
            return;
        }
        await this.write(docId, (tree) => {
            tree.setDeleted(containerId, deletedAt?.toISOString() ?? null);
            return undefined;
        });
    }

    /** Takes a container out of its document for good — a hard delete, or a move into another tree. */
    async forget(containerId: string): Promise<void> {
        const docId = await this.documentOf(containerId);
        if (docId === undefined) {
            return;
        }
        await this.write(docId, (tree) => {
            tree.detach(containerId);
            return undefined;
        });
    }

    /**
     * The same, for a whole subtree at once — what the purge needs (ADR 0123).
     *
     * Grouped by document and written **once per document**, because a `write` publishes an update to
     * every subscribed peer and one per row would be five hundred frames for one delete.
     *
     * It has to be explicit. {@link reconcile} deliberately *skips* a placement naming a container it
     * has no row for — that is what a container created by a disconnected peer looks like, and
     * deleting the node would be the server erasing an edit it merely arrived at out of order — so
     * nothing will ever clean up after a hard delete on its own. A purge that does not come through
     * here leaves the node in the document for good: in the backup, and on every desktop peer's
     * durable copy.
     *
     * The rows are read **before** they are deleted, so the caller detaches first and deletes second.
     * That ordering is the recoverable one: a detach that lands with the delete failing leaves a row
     * that is still trashed and still purgeable next time round, where a delete that lands with the
     * detach failing leaves a placement nothing will ever collect.
     */
    async forgetMany(containerIds: readonly string[]): Promise<void> {
        if (containerIds.length === 0) {
            return;
        }
        const byDocument = new Map<string, string[]>();
        for (const containerId of containerIds) {
            const docId = await this.documentOf(containerId);
            if (docId === undefined) {
                // A root has no node in anybody's document — it *is* the document.
                continue;
            }
            const held = byDocument.get(docId) ?? [];
            held.push(containerId);
            byDocument.set(docId, held);
        }
        await this.detachByDocument(byDocument);
    }

    /**
     * {@link forgetMany} for rows whose document the caller already knows — read before a delete it
     * could not detach ahead of, as a destroy inside the projection's transaction (`destroyWithin`).
     * A row with no parent is a root and has no node in anybody's document — it *is* the document.
     */
    async forgetPlaced(rows: readonly { id: string; parentId: string | null; rootId: string }[]): Promise<void> {
        const byDocument = new Map<string, string[]>();
        for (const row of rows) {
            if (row.parentId === null) {
                continue;
            }
            const held = byDocument.get(row.rootId) ?? [];
            held.push(row.id);
            byDocument.set(row.rootId, held);
        }
        await this.detachByDocument(byDocument);
    }

    /** Detaches each document's ids from it, in one write per document. */
    private async detachByDocument(byDocument: ReadonlyMap<string, readonly string[]>): Promise<void> {
        for (const [docId, ids] of byDocument) {
            await this.write(docId, (tree) => {
                for (const id of ids) {
                    tree.detach(id);
                }
                return undefined;
            });
        }
    }

    // --- what a page's text says about its own children ------------------------------------------

    /**
     * Records the structure a document's **text** decides: the sections its headings stand for, the
     * fenced blocks, and the containers whose embeds say which heading holds them (ADR 0011, ADR
     * 0011). Called by `DocumentProjection` once a settle has worked all of that out.
     *
     * The projection wrote those rows in SQL and nowhere else, which left the document knowing
     * nothing about any of it — and this document is the authority on placement (ADR 0003). So the
     * next settle compared the two, found a picture whose row said "under the second heading" and
     * whose node said "under the page", believed the node, and moved the picture back out. The text
     * won whenever somebody typed and the document won whenever anybody's peer settled, which is a
     * picture that will not stay where it was dropped, and a heading whose contents are not in any
     * peer's tree.
     *
     * One write for the whole page. `levels` is parent-first — a section has to be in the document
     * before what is written under it can be placed there — and each level carries its live children
     * in the order the text puts them in. `forgotten` is what the text no longer has: a heading that
     * is gone, taking its subsections with it.
     *
     * Answers with the key the document gave each of them, because Loro's fractional indices are not
     * the keys the projection computed and the columns have to end up holding the document's.
     */
    async arrange(
        docId: string,
        levels: readonly { parentId: string; children: readonly string[] }[],
        forgotten: readonly string[]
    ): Promise<Map<string, string>> {
        const apply = (): Promise<Map<string, string>> =>
            this.write(docId, (tree) => {
                for (const id of forgotten) {
                    tree.detach(id);
                }
                const keys = new Map<string, string>();
                for (const level of levels) {
                    // Asked one by one rather than by listing the level: `placementOf` is an index
                    // lookup, and this runs after every burst of typing in every open document.
                    let held = level.children.map((id) => tree.placementOf(id));
                    const settled = held.every(
                        (placement, at) =>
                            placement?.parentId === level.parentId &&
                            (at === 0 || placement.sortKey > held[at - 1]!.sortKey)
                    );
                    if (!settled) {
                        for (const [at, id] of level.children.entries()) {
                            tree.place(id, level.parentId, at);
                        }
                        held = level.children.map((id) => tree.placementOf(id));
                    }
                    for (const [at, id] of level.children.entries()) {
                        const key = held[at]?.sortKey;
                        if (key !== undefined) {
                            keys.set(id, key);
                        }
                    }
                }
                return keys;
            });

        try {
            return await apply();
        } catch (error) {
            // The same recovery {@link placing} makes, for the same reason: a parent this document
            // has never heard of means the document is missing something the columns know, and that
            // is repairable on the spot.
            if (!(error instanceof Error) || !error.message.startsWith("Not in this tree document")) {
                throw error;
            }
            this.deps.log.warn({ docId }, "tree document did not know a page's parent; rebuilding it");
            await this.rebuild(docId);
            return apply();
        }
    }

    // --- document → columns ---------------------------------------------------------------------

    /**
     * Writes the columns from the document. Runs on settle, which is to say after a peer's update has
     * been applied and the burst it belonged to has gone quiet.
     *
     * A node naming a container this server has never heard of is **skipped, not deleted**: that is
     * what a container created by a disconnected peer looks like for the moment between its structural
     * update arriving and its row being created, and deleting the node would be the server erasing an
     * edit it merely arrived at out of order.
     *
     * ### A peer's placement is checked before it is believed (ADR 0112)
     *
     * The document is the authority on *order*, and it is a peer's to edit with `edit` on the ACL
     * root. It is not the authority on *which region a container is in*: that is what the ACL is, and
     * a REST move that would carry a container out of its governing chain needs `admin`
     * (`ContainerService.assertMayReparent`). The first version of this wrote whatever parent a node
     * named straight into `parent_id`, which let anybody with `edit` on a shared folder move the
     * owner's document under a folder of their own — where they own the chain, and are therefore
     * `admin` on it — with one binary frame. So a placement is written only when its parent is a row
     * in this same region, is not in the trash, and would take the child by the containment rule; a
     * placement that fails any of those is **reverted in the document** to what the columns say, and
     * the stray node — one naming a container that has a row but lives in another region — is
     * detached. A node naming a container with no row at all is still left alone, for the reason
     * above.
     *
     * ### Nor is a placement that would close a cycle (14 December review, M3)
     *
     * The document cannot hold a cycle; its placements can describe one, through a second node for
     * a container (`tree/guards.ts`). So a placement is believed only when its chain in the document
     * climbs to this document's root, and only when its new parent does not have it among its
     * ancestors **in the columns as they stand at that step** — a placement applied earlier in this
     * same loop has already moved them. One that would close a cycle waits for the rest of the loop
     * (a swap of two folders' nesting is two placements in either order) and is refused only if it
     * still would.
     */
    async reconcile(docId: string): Promise<ContainerChangeEvent[]> {
        const doc = await this.deps.crdt.document(docId, "tree");
        const placements = new ContainerTree(doc, docId).placements();
        const state: ReconcileState = {
            docId,
            rows: new Map((await this.region(docId)).map((row) => [row.id, row])),
            rooted: rootedPlacements(placements, docId),
            changes: [],
            reverts: [],
            strays: new Set(),
            cyclic: []
        };

        for (const placement of placements) {
            await this.settlePlacement(state, placement);
        }
        await this.settleCyclic(state);

        if (state.reverts.length > 0 || state.strays.size > 0) {
            // One write, after the columns: this publishes an update and the settle it causes runs
            // this method again, which then finds the document and the columns agreeing.
            await this.putBack(docId, state.reverts, state.strays);
        }

        return state.changes;
    }

    /** One placement of {@link reconcile}'s loop: skipped, refused, put off as cyclic, or written. */
    private async settlePlacement(state: ReconcileState, placement: ContainerPlacement): Promise<void> {
        const { docId, rows } = state;
        if (placement.containerId === docId || placement.parentId === null) {
            // The document's own root is placed by whatever holds *it*, not by this document — and a
            // parentless node naming anything else is a tree beside this one, see `rootedPlacements`.
            return;
        }
        if (!state.rooted.has(placement.containerId)) {
            this.deps.log.warn(
                { docId, containerId: placement.containerId, parentId: placement.parentId },
                "a peer's placement hangs from a node outside the document's root and was ignored"
            );
            return;
        }
        if (this.held.has(placement.containerId)) {
            // A server write is between the document and the columns for it (`hold`).
            this.deferred.set(placement.containerId, docId);
            return;
        }
        const row = rows.get(placement.containerId);
        if (!row) {
            await this.noteUnheld(docId, placement.containerId, state.strays);
            return;
        }
        const parent = rows.get(placement.parentId);
        if (row.parentId !== placement.parentId) {
            const refusal = await this.refuses(row, parent);
            if (refusal) {
                this.refuse(state, row, placement, refusal);
                return;
            }
            if (closesCycle((id) => rows.get(id)?.parentId, row.id, placement.parentId)) {
                state.cyclic.push(placement);
                return;
            }
        }
        state.changes.push(...(await this.applyPlacement(placement, row, parent)));
    }

    /**
     * The placements {@link settlePlacement} put off because they would have closed a cycle, asked
     * again now that the rest of the loop has moved the columns — repeatedly, while that makes
     * progress — and refused, like any other refusal, if they still would.
     */
    private async settleCyclic(state: ReconcileState): Promise<void> {
        let pending = state.cyclic;
        while (pending.length > 0) {
            const still: ContainerPlacement[] = [];
            for (const placement of pending) {
                const row = state.rows.get(placement.containerId)!;
                if (closesCycle((id) => state.rows.get(id)?.parentId, row.id, placement.parentId!)) {
                    still.push(placement);
                } else {
                    const parent = state.rows.get(placement.parentId!);
                    state.changes.push(...(await this.applyPlacement(placement, row, parent)));
                }
            }
            if (still.length === pending.length) {
                for (const placement of still) {
                    const row = state.rows.get(placement.containerId)!;
                    this.refuse(state, row, placement, "the container would be inside its own subtree");
                }
                return;
            }
            pending = still;
        }
    }

    /** Logs a refused placement and queues the document's revert to what the columns say. */
    private refuse(state: ReconcileState, row: RegionRow, placement: ContainerPlacement, refusal: string): void {
        this.deps.log.warn(
            { docId: state.docId, containerId: row.id, parentId: placement.parentId, refusal },
            "a peer's placement was refused and reverted"
        );
        if (row.parentId !== null) {
            state.reverts.push({ containerId: row.id, parentId: row.parentId });
        }
    }

    /**
     * A node naming a container the region does not hold: a stray to detach when the container is a
     * row somewhere else, and otherwise (a peer's create whose row has not arrived yet) logged and left.
     */
    private async noteUnheld(docId: string, containerId: string, strays: Set<string>): Promise<void> {
        if (await this.existsElsewhere(docId, containerId)) {
            strays.add(containerId);
        } else {
            this.deps.log.debug({ docId, containerId }, "tree document names a container this server has no row for");
        }
    }

    /**
     * Writes a placement {@link reconcile} accepted into the columns, and answers its events: `moved`
     * when the parent or the key changed, then whatever the deletion flag says. A move that only
     * re-keyed the row among the same siblings is a `reorder`, and one that comes with the row's own
     * restore is a step of that restore (`ContainerChangeEvent.incidental`), so a workflow trigger
     * hears one action.
     *
     * The write is a compare-and-set against the place {@link reconcile} read. The document was read
     * before the region, so a row whose columns moved since (a REST move, which writes the document
     * and then the columns; the projection re-homing a section before it arranges the document) is
     * one this placement is older than: writing it put the old parent back, and announced it as a
     * `moved`, until the next settle undid both. Such a row is left for that settle to compare.
     */
    private async applyPlacement(
        placement: ContainerPlacement,
        row: RegionRow,
        parent: RegionRow | undefined
    ): Promise<ContainerChangeEvent[]> {
        const from = row.parentId;
        const moves = from !== placement.parentId || row.sortKey !== placement.sortKey;
        if (moves) {
            const written = await this.deps.db
                .update(containers)
                .set({ parentId: placement.parentId, sortKey: placement.sortKey, updatedAt: new Date() })
                .where(
                    and(
                        eq(containers.id, placement.containerId),
                        row.parentId === null ? isNull(containers.parentId) : eq(containers.parentId, row.parentId),
                        eq(containers.sortKey, row.sortKey)
                    )
                )
                .returning({ id: containers.id });
            if (written.length === 0) {
                this.deps.log.debug({ containerId: row.id }, "a row moved while the tree settled; left to the next");
                return [];
            }
            // The columns as the rest of this reconcile must see them (`closesCycle`).
            row.parentId = placement.parentId;
            row.sortKey = placement.sortKey;
        }
        const deletion = await this.reconcileDeletion(placement, row, parent);
        if (!moves) {
            return deletion;
        }
        const restored = deletion.some(
            (event) => event.containerId === placement.containerId && event.change === "restored"
        );
        const incidental = restored ? "restore" : from === placement.parentId ? "reorder" : undefined;
        const moved: ContainerChangeEvent = {
            containerId: placement.containerId,
            parentId: placement.parentId,
            change: "moved",
            ...(incidental && { incidental })
        };
        return [moved, ...deletion];
    }

    /**
     * Brings a row's trash state in line with its node's delete flag, marking the subtree, and answers
     * the changes it made: the subject's, then its collateral's (`service/trashing.ts`) — the links
     * elsewhere and the separately shared rows a reader of the subject alone would not hear about.
     * Empty when the two agree or the difference carries no information.
     */
    private async reconcileDeletion(
        placement: ContainerPlacement,
        row: RegionRow,
        parent: RegionRow | undefined
    ): Promise<ContainerChangeEvent[]> {
        /*
         * **The document records the subject of a delete; the columns record its collateral, and
         * the two are not the same list.**
         *
         * `TreeDocument.setDeleted` flags the container that was deleted and says so out loud —
         * "the subtree beneath it follows in SQL, as it always has" — because writing the flag
         * onto every descendant would make a restore depend on nobody having touched one of them
         * in between. `ContainerService.remove` therefore marks one node here and a whole subtree
         * there, on purpose.
         *
         * Compared node by node, that difference reads as a disagreement about every descendant:
         * the child of a trashed folder has no flag, its row is in the trash, and the branch below
         * "restores" it. It did. A folder was trashed, the next settle lifted its children back
         * out, `purgeSubtree` then found live rows under a trashed parent and *rescued* them into
         * the account root — which is what that code is for — and the sweep left them there,
         * alive, at the top level, with the folder gone.
         *
         * So: **the absence of a flag under a trashed parent carries no information.** The
         * document is not asserting that the row is alive; it has nothing to say about it, and the
         * conservative reading is the only safe one — this is somebody's tree. A genuine restore
         * still lands, because a restore's subject has a live parent: `ContainerService.restore`
         * re-homes to the root rather than putting anything back inside the trash.
         *
         * **A link to something in the trash is the same case.** `remove` trashes the links pointing
         * into what it deletes, and those live anywhere — a draft's link sits in the account's
         * Drafts folder, whose parent is alive — so each was "restored" a second after the delete
         * and stayed behind as a link to nothing. A genuine restore of the target brings its links
         * back in SQL (`ContainerService.restore`), and a link restored on its own would point
         * into the trash, so there is nothing for the document to say here either.
         *
         * The delete direction needs no such guard. A flag *is* information, and `trashSubtree`
         * applies it downwards exactly as a REST delete does — the same statement, since 2026-12-14,
         * so a child trashed earlier keeps its own stamp here too.
         *
         * A restore takes back what the subject's own delete reached, as a REST restore does (ADR
         * 0123): the rows carrying the subject's stamp. It used to take the whole subtree, which also
         * raced `ContainerService.restore` itself — that writes the flag first, and a settle landing
         * before its stamped SQL restore brought back a child trashed separately, earlier.
         */
        const collateral = parent?.deletedAt != null || row.targetTrashed;
        const shouldBeDeleted = placement.deletedAt !== null;
        const subject = { containerId: placement.containerId, parentId: placement.parentId };
        if (shouldBeDeleted && row.deletedAt === null) {
            // **The server's clock, not the peer's stamp** (14 December review, M3). The flag says
            // *that* it was deleted; when is this server's to say. A back-dated stamp had the
            // retention sweep purge the subtree within the hour, and one that is not a date at all
            // threw out of every settle of the document from then on.
            const others = await trashSubtree(this.deps.db, this.deps.log, placement.containerId, new Date());
            return [{ ...subject, change: "deleted" }, ...others];
        } else if (!shouldBeDeleted && row.deletedAt !== null && !collateral) {
            const others = await restoreSubtree(this.deps.db, this.deps.log, placement.containerId, "own");
            return [{ ...subject, change: "restored" }, ...others];
        }
        return [];
    }

    /** Writes the refused placements back into the document and detaches the stray nodes, in one write. */
    private async putBack(
        docId: string,
        reverts: { containerId: string; parentId: string }[],
        strays: Set<string>
    ): Promise<void> {
        await this.write(docId, (held) => {
            for (const revert of reverts) {
                try {
                    held.place(revert.containerId, revert.parentId);
                } catch (error) {
                    // A move the tree refuses — the old parent is beneath the node now — or a parent
                    // the document no longer has. The columns were never moved, so leaving this one
                    // node as it is costs a warning per settle, where throwing lost every other revert
                    // and every stray with it.
                    this.deps.log.warn({ err: error, docId, ...revert }, "could not revert a refused placement");
                }
            }
            for (const stray of strays) {
                // Childless by now: whatever a peer hung under it has just been moved back.
                held.detach(stray);
            }
            return undefined;
        });
    }

    /**
     * Why a peer's placement of `row` under `parent` is not one the columns will take, or undefined
     * when it is. The same three questions `ContainerService.create` and `move` ask, in the same
     * order — a placement that a REST call would refuse is refused here too.
     */
    private async refuses(row: RegionRow, parent: RegionRow | undefined): Promise<string | undefined> {
        if (!parent) {
            return "the parent is not in this document's region";
        }
        if (parent.deletedAt !== null) {
            return "the parent is in the trash";
        }
        try {
            await this.deps.types.assertCreatableIn(row.type, parent.type);
        } catch {
            return `a ${row.type} cannot be put inside a ${parent.type}`;
        }
        return undefined;
    }

    /**
     * Whether a container id the region does not hold is nonetheless a row in another tree. A row
     * whose root is this document is not a stray: it was created (node first, then the row) after
     * {@link reconcile} read the region, and detaching it would lose it until the next rebuild.
     */
    private async existsElsewhere(docId: string, containerId: string): Promise<boolean> {
        const [row] = await this.deps.db
            .select({ rootId: containers.rootId })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        return row !== undefined && row.rootId !== docId;
    }

    // --- columns → document ---------------------------------------------------------------------

    /**
     * Builds a document from the columns, adding whatever it is missing and taking out whatever SQL
     * no longer has. Idempotent, and the only thing that ever writes a document from SQL — the first
     * build of a root's document, and the repair when one has drifted.
     */
    async rebuild(docId: string): Promise<void> {
        const byParent = childrenByParent(await this.region(docId), docId);

        const placed: ContainerPlacement[] = [];
        await this.write(docId, (tree) => {
            tree.ensureRoot();
            // Breadth first from the root, so a parent is always in the document before its children.
            const queue = [docId];
            const known = new Set([docId]);
            while (queue.length > 0) {
                const parentId = queue.shift()!;
                for (const child of byParent.get(parentId) ?? []) {
                    tree.place(child.id, parentId);
                    tree.setDeleted(child.id, child.deletedAt?.toISOString() ?? null);
                    known.add(child.id);
                    queue.push(child.id);
                }
            }
            for (const placement of tree.placements()) {
                if (!known.has(placement.containerId)) {
                    // In the document and not in the region any more: hard-deleted, or moved into
                    // another tree by an instance whose detach did not reach this document.
                    tree.detach(placement.containerId);
                }
            }
            placed.push(...tree.placements());
            return undefined;
        });

        await this.rewriteSortKeys(docId, placed);
    }

    /**
     * The containers one root governs: itself, and every descendant. A method rather than a bare call
     * to `readRegion` because the race tests interpose on it to land a create between the read and
     * what follows (`tree-races.integration.test.ts`).
     */
    private async region(docId: string): Promise<RegionRow[]> {
        return readRegion(this.deps.db, docId);
    }

    /** Rewrites every sort key (and parent) in the region from the document's placements, in batches. */
    private async rewriteSortKeys(docId: string, placed: ContainerPlacement[]): Promise<void> {
        // Loro's fractional indices are not the ones `fractional-indexing` produced, so every sort key
        // in the region is rewritten from what the document now says. Order is unchanged: the document
        // was built in the order the columns already had.
        //
        // **Not announced**, unlike every other sort-key rewrite (2026-12-14): this is a repair, the
        // order every reader already holds is the order written here, and announcing it would be one
        // event per container in the region — seventeen thousand of them, below. The cost, accepted for
        // a repair: a reader later pushed one row's new key beside its siblings' old ones compares
        // keys from two schemes, and may misplace that row until it lists the level again.
        //
        // **In batches, not one statement per node.** This used to be a `for` loop with an `await`
        // inside it, which is a round trip per container: on a region of seventeen thousand — an
        // ordinary size for an account a test suite has been writing into for weeks — the repair took
        // about a hundred seconds, and the create that triggered it never answered. A repair that
        // takes longer than the request waiting on it is not a repair; the caller times out, retries,
        // and rebuilds again.
        const rewritten = placed.filter((placement) => placement.containerId !== docId && placement.parentId !== null);
        for (let at = 0; at < rewritten.length; at += rebuildBatch) {
            const batch = rewritten.slice(at, at + rebuildBatch);
            const values = sql.join(
                batch.map(
                    (placement) =>
                        sql`(${placement.containerId}::uuid, ${placement.parentId}::uuid, ${placement.sortKey}::text)`
                ),
                sql`, `
            );
            await this.deps.db.execute(sql`
                update ${containers} as c
                set parent_id = v.parent_id, sort_key = v.sort_key
                from (values ${values}) as v(id, parent_id, sort_key)
                where c.id = v.id and c.sort_key <> v.sort_key
            `);
        }
    }

    /**
     * The write itself, with one retry through {@link rebuild}.
     *
     * A parent the document has never heard of is not a reason to refuse a create: it means this
     * document is missing something the columns know, and a repair can fix that on the spot.
     * Refusing would leave an installation unable to make a container until somebody ran a job.
     */
    private async placing(
        docId: string,
        containerId: string,
        parentId: string,
        index: number | undefined
    ): Promise<string> {
        const attempt = (): Promise<string> =>
            this.write(docId, (tree) => {
                tree.place(containerId, parentId, this.loroIndex(tree, parentId, index));
                return tree.placementOf(containerId)?.sortKey ?? unorderedSortKey;
            });
        try {
            return await attempt();
        } catch (error) {
            if (!(error instanceof Error) || !error.message.startsWith("Not in this tree document")) {
                throw error;
            }
            this.deps.log.warn({ docId, parentId }, "tree document did not know the parent; rebuilding it");
            await this.rebuild(docId);
            return attempt();
        }
    }

    /**
     * A single mutation of one tree document: applied, persisted and broadcast, with the result of the
     * callback handed back to the caller. `CrdtService.mutate` holds the document's lock for the
     * duration, which is what stops two structural changes from interleaving inside one document.
     */
    private async write<T>(docId: string, mutation: (tree: ContainerTree) => T): Promise<T> {
        // This instance's replica may be behind: the bus is best-effort, and a second instance that
        // heard nothing would otherwise place a container beside siblings it does not know about, or
        // fail to find the parent altogether. The log is the ordering authority, so catching up to it
        // first is what makes a structural write correct on any instance rather than only on the one
        // that made the last one.
        await this.deps.crdt.catchUp(docId, "tree");
        let result!: T;
        let failure: unknown;
        // The document the callback is handed is deliberately ignored: `view` reaches the same one,
        // and going through it is what keeps the index beside it rather than rebuilding it here.
        const applied = await this.deps.crdt.mutate(docId, "tree", () => {
            try {
                // Kept beside the document rather than rebuilt per write: constructing one indexes
                // every node in the root's document, which was the last cost here that grew with the size of
                // the tree instead of with the size of the change. `CrdtService.view` drops it the
                // moment anything imports into the document, and `place`/`detach` keep it current as
                // this write goes — so the instance handed back is never one that has missed a change.
                result = mutation(this.deps.crdt.view(docId, "tree", (held) => new ContainerTree(held, docId)));
            } catch (error) {
                // Loro refuses a move that would swallow the mover. Rethrowing here would leave the
                // document's lock holding a half-applied change, so the failure is carried out.
                failure = error;
            }
        });
        if (failure !== undefined) {
            throw failure instanceof Error && /cycl|ancestor/i.test(failure.message)
                ? badRequest("A container cannot be moved into its own subtree")
                : failure;
        }
        if (applied) {
            this.deps.publish(docId, applied.payload);
        }
        return result;
    }

    /**
     * Translates an index among the siblings a person can see into an index among the nodes the
     * document holds. They differ by whatever is in the trash, which the sidebar does not show and the
     * document does not forget.
     */
    private loroIndex(tree: ContainerTree, parentId: string, index: number | undefined): number | undefined {
        if (index === undefined) {
            return undefined;
        }
        const siblings = tree
            .placements()
            .filter((placement) => placement.parentId === parentId)
            .sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
        let seen = 0;
        for (let position = 0; position < siblings.length; position += 1) {
            if (seen === index) {
                return position;
            }
            if (siblings[position]!.deletedAt === null) {
                seen += 1;
            }
        }
        return siblings.length;
    }
}
