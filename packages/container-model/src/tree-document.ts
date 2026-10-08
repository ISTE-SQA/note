// Types only: this package has no runtime dependency on Loro, and must not grow one. Both callers
// (the server's CrdtService, the desktop app's local peer) already hold a real `LoroDoc` and hand it
// in — which is also what lets the browser's WASM build and Node's native build use the same code.
import type { LoroDoc, LoroTree, LoroTreeNode, TreeID } from "loro-crdt";

/**
 * The containment tree as a Loro movable tree (Note.md D2, §3.2; ADR 0003).
 *
 * ### What a tree document covers
 *
 * One document per **root** — a container with no parent. The document holds exactly the containers
 * under it, and no others. That boundary is not an implementation detail, it is the whole reason the
 * document can be handed to a client at all: grants inherit all the way down and nothing breaks the
 * chain (ADR 0112), so everything in one document is governed by one set of grants, and subscribing
 * to it is a single permission question, asked about the container it is named after, answered by the
 * one guard (CLAUDE.md §4.2).
 *
 * ### What is in a node, and what is deliberately not
 *
 * A node carries its container's id and nothing else except the trash flag. Not the title, not the
 * type, not the icon: those are columns, they are read by the sidebar without loading a document, and
 * a second copy of them here would be a second thing to keep true. The structure — who is whose
 * parent, and in what order — is what this document is for, and it is the only thing in it that no
 * column can decide on its own when two peers disagree.
 *
 * ### Deletion is a flag, not a `tree.delete`
 *
 * The product's delete is soft and reversible (a trash), so the node stays and `deletedAt` is set in
 * its data. Loro's own `delete` is kept for the one case that really removes a node from this
 * document: a container moving out of this tree and into another one. Modelling the trash as a
 * flag also makes delete-versus-restore across two disconnected peers a last-write-wins on one map
 * key, which is the answer the product already gives everywhere else (CLAUDE.md §4.3).
 */

/** The tree container's name inside the document. One per document; the root node is the root. */
export const containerTreeKey = "containers";

export interface ContainerTreeData extends Record<string, unknown> {
    /** Ours. Loro's own `TreeID` is per-peer and cannot be chosen, so the mapping lives in the node. */
    containerId: string;
    /** ISO 8601 while the container is in the trash; absent or null while it is live. */
    deletedAt?: string | null;
}

/** One container's structural facts, as the document has them. */
export interface ContainerPlacement {
    containerId: string;
    /** The document's own root answers `null`: its placement belongs to another document, or nowhere. */
    parentId: string | null;
    /** Loro's fractional index, which is what `container.sort_key` mirrors. */
    sortKey: string;
    deletedAt: string | null;
}

/**
 * The sort key of a node Loro has not given a fractional index — which happens only for the root, and
 * for a document a peer wrote with the fractional index switched off. Sorts before every real key.
 */
export const unorderedSortKey = "";

/**
 * A view over one document, holding the containerId-to-node index the tree needs to be addressable by
 * the ids the rest of the product uses.
 *
 * **Building it walks every node**, so it is not cheap over a large tree — 25ms across thirteen
 * thousand nodes, 120ms across thirty-two. That is a cost per *write*, not per node written, so a
 * caller that constructs one per structural change makes every create pay for the size of the whole
 * workspace. `CrdtService.view` therefore keeps one beside the document instead.
 *
 * **Holding one is safe only against its own edits.** {@link place}, {@link detach} and {@link root}
 * keep the index current as they go, so an instance that performs every change stays correct
 * indefinitely. An update *imported* from anywhere else can add or remove nodes it has never seen, and
 * an instance that has missed one will happily place a container under a node that is gone. The
 * server's rule is the simple one: every import path drops the held view, and the next write builds a
 * fresh index.
 */
export class ContainerTree {
    private readonly tree: LoroTree<ContainerTreeData>;
    /** containerId → Loro's id for its node, rebuilt from the document rather than remembered. */
    private readonly index = new Map<string, TreeID>();
    /**
     * containerId → **every** live node naming it, for the containers that have more than one.
     *
     * A container made by a peer with no server is placed in that peer's copy of this document, and
     * its create can reach the server before the update that placed it does; the server, finding no
     * node, places it too. Nothing is wrong on either side, and after the merge two nodes name one
     * container. Read as two containers, they disagreed: a delete flagged the node its writer had
     * indexed, the other still said live, and the server's reconcile restored the row from one on a
     * settle and trashed it from the other on the next — a sent chat draft coming back for every
     * window, days later, at each change anywhere in the tree (2026-10-08).
     *
     * So they are **one container**: one node answers for it ({@link index}, the same one on every
     * peer — see {@link earlier}), a trash or a restore is written to all of them, and it is in the
     * trash while any of them says so. Nothing is merged away: a node another peer is still moving
     * things under is not this view's to delete.
     */
    private readonly twins = new Map<string, TreeID[]>();

    constructor(
        doc: LoroDoc,
        /** The root this document is named after. Its node is the tree's one root node. */
        readonly rootContainerId: string
    ) {
        // `getTree`'s type parameter names the *container*, not what a node's data holds, and a
        // `LoroDoc` handed in from outside carries no schema. So the shape of a node's data is
        // asserted here, once, and is the only unchecked step in the file.
        this.tree = doc.getTree(containerTreeKey) as unknown as LoroTree<ContainerTreeData>;
        // Every peer that writes has to agree, or a peer with it switched off silently gives every
        // node it moves the same default index and the order stops being a total one. Jitter keeps
        // two peers inserting at the same position from generating the same key, which is what turns
        // a concurrent insert into an arbitrary-but-stable order instead of a tie broken by id.
        if (!this.tree.isFractionalIndexEnabled()) {
            this.tree.enableFractionalIndex(2);
        }
        // Live nodes only. A node Loro has deleted is one whose container left this tree, and it
        // is not here any more in every sense that matters — including that placing the container
        // back must make a new node rather than resurrect a tombstone whose parent is the trash.
        for (const node of this.tree.getNodes({ withDeleted: false })) {
            const containerId = idOf(node);
            if (containerId !== undefined) {
                const held = this.index.get(containerId);
                if (held === undefined) {
                    this.index.set(containerId, node.id);
                } else {
                    this.twins.set(containerId, [...(this.twins.get(containerId) ?? [held]), node.id]);
                    this.index.set(containerId, earlier(held, node.id));
                }
            }
            // See {@link release}: this loop is the expensive one, because it touches every node.
            release(node);
        }
    }

    /**
     * Lets go of the document this view was built over.
     *
     * Only the handle the constructor took; the nodes it walked are released as it goes, and the
     * ones {@link node} and {@link root} hand out belong to whoever asked for them. Optional in the
     * sense that a process which keeps its document for ever loses nothing by skipping it — and
     * required of one that does not, which is the desktop app since ADR 0041.
     */
    free(): void {
        release(this.tree);
    }

    /** The root node, created on first use so an empty document is a usable one. See {@link node}. */
    root(): LoroTreeNode<ContainerTreeData> {
        const existing = this.node(this.rootContainerId);
        if (existing) {
            return existing;
        }
        const created = this.tree.createNode();
        const data = created.data;
        data.set("containerId", this.rootContainerId);
        this.index.set(this.rootContainerId, created.id);
        release(data);
        return created;
    }

    /**
     * The node for a container, **owned by the caller**: it is a Loro handle, and one that is not
     * released pins the whole document (see {@link release}). Prefer a method of this class that
     * answers a question, because those let go of what they used; where the node itself is what is
     * wanted, `free()` it when done.
     */
    /** Makes sure the root node exists, without handing out a handle to it. See {@link node}. */
    ensureRoot(): void {
        release(this.root());
    }

    node(containerId: string): LoroTreeNode<ContainerTreeData> | undefined {
        const id = this.index.get(containerId);
        return id === undefined ? undefined : this.tree.getNodeByID(id);
    }

    has(containerId: string): boolean {
        const node = this.node(containerId);
        release(node);
        return node !== undefined;
    }

    /**
     * Adds a container under a parent already in this document, or moves it there if it is already
     * here. Idempotent, because both the migration that builds a document from the columns and the
     * reconciler that repairs one call it about containers that may or may not be present.
     */
    place(containerId: string, parentContainerId: string, index?: number): void {
        if (containerId === this.rootContainerId) {
            throw new Error("The root of a tree document cannot be placed inside it");
        }
        const parent = this.node(parentContainerId);
        if (!parent) {
            throw new Error(`Not in this tree document: ${parentContainerId}`);
        }
        try {
            const existing = this.node(containerId);
            if (existing) {
                existing.move(parent, index);
                release(existing);
                return;
            }
            const created = parent.createNode(index);
            const data = created.data;
            data.set("containerId", containerId);
            this.index.set(containerId, created.id);
            release(data);
            release(created);
        } finally {
            release(parent);
        }
    }

    /**
     * Marks a container as in the trash, or takes it out again. Only the container named — the
     * subtree beneath it follows in SQL, as it always has, and writing the flag onto every descendant
     * would make a restore depend on nobody having touched one of them in between.
     */
    setDeleted(containerId: string, deletedAt: string | null): void {
        for (const id of this.nodesOf(containerId)) {
            const node = this.tree.getNodeByID(id);
            if (!node) {
                continue;
            }
            const data = node.data;
            data.set("deletedAt", deletedAt);
            release(data);
            release(node);
        }
    }

    /**
     * Takes a container out of this document entirely, with its subtree. For a container leaving this
     * tree — a move into another one, or a hard delete — and for nothing else. A trashed
     * container stays; see {@link setDeleted}.
     */
    detach(containerId: string): void {
        for (const id of this.nodesOf(containerId)) {
            const node = this.tree.getNodeByID(id);
            if (!node) {
                continue;
            }
            for (const descendant of descendants(node)) {
                const inner = idOf(descendant) ?? "";
                this.index.delete(inner);
                this.twins.delete(inner);
                release(descendant);
            }
            this.tree.delete(node.id);
            release(node);
        }
        this.index.delete(containerId);
        this.twins.delete(containerId);
    }

    /** Every container in the document, the root included, in no particular order. */
    placements(): ContainerPlacement[] {
        const result: ContainerPlacement[] = [];
        for (const node of this.tree.getNodes({ withDeleted: false })) {
            const containerId = idOf(node);
            // One placement per container: a twin that does not answer for it says nothing of its own.
            if (containerId !== undefined && this.index.get(containerId) === node.id) {
                result.push(this.placementFor(node, containerId));
            }
            // A node with no container id is a node some other peer half-wrote. Skipping it is
            // right: the reconciler decides what SQL should say, and it can only say it about
            // containers it can name. Either way the handle is this loop's to let go of.
            release(node);
        }
        return result;
    }

    /**
     * One container's placement, found through the id map rather than by listing the document.
     *
     * This used to be `placements().find(...)`, which walked every node in the document — calling
     * `fractionalIndex()` and three `data.get()`s on each — to answer a question about one of them.
     * Every create pays for this call once, to read back the sort key it has just written, so the
     * cost of adding a container grew with the size of the whole tree: 41ms of it at eight
     * thousand nodes, against 0.1ms for the Loro write it was reading back.
     */
    placementOf(containerId: string): ContainerPlacement | undefined {
        const node = this.node(containerId);
        if (node === undefined) {
            return undefined;
        }
        try {
            return this.placementFor(node, containerId);
        } finally {
            release(node);
        }
    }

    /**
     * Shared by both, so the listing and the single lookup cannot drift into disagreeing about what a
     * placement is.
     */
    private placementFor(node: LoroTreeNode<ContainerTreeData>, containerId: string): ContainerPlacement {
        const data = node.data;
        const parent = containerId === this.rootContainerId ? undefined : node.parent();
        try {
            const deletedAt = data.get("deletedAt");
            return {
                containerId,
                parentId: idOf(parent) ?? null,
                sortKey: node.fractionalIndex() ?? unorderedSortKey,
                deletedAt: typeof deletedAt === "string" ? deletedAt : this.trashedTwin(containerId)
            };
        } finally {
            release(data);
            release(parent);
        }
    }

    /** Every live node naming this container: usually one, see {@link twins}. */
    private nodesOf(containerId: string): TreeID[] {
        const twins = this.twins.get(containerId);
        if (twins) {
            return twins;
        }
        const id = this.index.get(containerId);
        return id === undefined ? [] : [id];
    }

    /**
     * The trash flag of whichever twin carries one. In the trash while **any** of them says so: a
     * restore writes every twin ({@link setDeleted}), so a twin still flagged is a delete nothing has
     * undone, and a twin that was never flagged is one the delete's writer could not see.
     */
    private trashedTwin(containerId: string): string | null {
        for (const id of this.twins.get(containerId) ?? []) {
            const node = this.tree.getNodeByID(id);
            const data = node?.data;
            const deletedAt = data?.get("deletedAt");
            release(data);
            release(node);
            if (typeof deletedAt === "string") {
                return deletedAt;
            }
        }
        return null;
    }
}

/**
 * Lets go of a Loro handle, where the runtime has one to let go of.
 *
 * `getTree`, a tree node and a node's `data` are each a WebAssembly object holding a reference into
 * Rust, and dropping the last JavaScript reference frees nothing until a finalizer runs — which may
 * be never. Worse, a live handle **pins the whole document it came from**, so a caller that frees its
 * `LoroDoc` still pays for it. Measured on this machine: building a view over a 3,000-node document
 * a hundred times cost 423 MB that never came back, about 1.4 KB per node walked.
 *
 * Guarded rather than called directly because this package types Loro and does not depend on it, so
 * the shape of what it is handed is the caller's build rather than this file's assumption.
 */
function release(handle: { free?: () => void } | undefined): void {
    handle?.free?.();
}

/**
 * Which of two nodes answers for a container they both name: the same choice on every peer, because it
 * is made from the ids alone, which every peer holds identically. Any total order would do.
 */
function earlier(left: TreeID, right: TreeID): TreeID {
    return left < right ? left : right;
}

function idOf(node: LoroTreeNode<ContainerTreeData> | undefined): string | undefined {
    if (node === undefined) {
        return undefined;
    }
    const data = node.data;
    try {
        const value = data.get("containerId");
        return typeof value === "string" ? value : undefined;
    } finally {
        release(data);
    }
}

function descendants(node: LoroTreeNode<ContainerTreeData>): LoroTreeNode<ContainerTreeData>[] {
    const found: LoroTreeNode<ContainerTreeData>[] = [];
    const queue = [...(node.children() ?? [])];
    while (queue.length > 0) {
        const next = queue.pop()!;
        found.push(next);
        queue.push(...(next.children() ?? []));
    }
    return found;
}
