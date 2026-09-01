// Types only: this package has no runtime dependency on Loro, and must not grow one. Both callers
// (the server's CrdtService, the desktop app's local peer) already hold a real `LoroDoc` and hand it
// in — which is also what lets the browser's WASM build and Node's native build use the same code.
import type { LoroDoc, LoroTree, LoroTreeNode, TreeID } from "loro-crdt";

/**
 * The containment tree as a Loro movable tree (Note.md D2, §3.2; ADR 0040, superseding ADR 0003).
 *
 * ### What a tree document covers
 *
 * One document per **ACL root** — a container whose grants are its own, either because it is a root or
 * because it broke inheritance. The document holds exactly the containers that root governs, and no
 * others. That boundary is not an implementation detail, it is the whole reason the document can be
 * handed to a client at all: subscribing to it is a single permission question, asked about the
 * container it is named after, answered by the one guard (CLAUDE.md §4.2). A subtree that broke
 * inheritance was broken off *precisely* so that some reader of the parent cannot see it, so it is
 * not in the parent's document — it is the root of its own, and its placement among its siblings
 * stays in SQL, changed only by an `admin`-gated move.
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
 * document: a container moving out of this ACL root and into another one. Modelling the trash as a
 * flag also makes delete-versus-restore across two disconnected peers a last-write-wins on one map
 * key, which is the answer the product already gives everywhere else (CLAUDE.md §4.3).
 */

/** The tree container's name inside the document. One per document; the root node is the ACL root. */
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
 * **Building it walks every node**, so it is not cheap over a large ACL root — 25ms across thirteen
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

    constructor(
        doc: LoroDoc,
        /** The ACL root this document is named after. Its node is the tree's one root node. */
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
        // Live nodes only. A node Loro has deleted is one whose container left this ACL root, and it
        // is not here any more in every sense that matters — including that placing the container
        // back must make a new node rather than resurrect a tombstone whose parent is the trash.
        for (const node of this.tree.getNodes({ withDeleted: false })) {
            const containerId = node.data.get("containerId");
            if (typeof containerId === "string") {
                this.index.set(containerId, node.id);
            }
        }
    }

    /** The root node, created on first use so an empty document is a usable one. */
    root(): LoroTreeNode<ContainerTreeData> {
        const existing = this.node(this.rootContainerId);
        if (existing) {
            return existing;
        }
        const created = this.tree.createNode();
        created.data.set("containerId", this.rootContainerId);
        this.index.set(this.rootContainerId, created.id);
        return created;
    }

    node(containerId: string): LoroTreeNode<ContainerTreeData> | undefined {
        const id = this.index.get(containerId);
        return id === undefined ? undefined : this.tree.getNodeByID(id);
    }

    has(containerId: string): boolean {
        return this.node(containerId) !== undefined;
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
        const existing = this.node(containerId);
        if (existing) {
            existing.move(parent, index);
            return;
        }
        const created = parent.createNode(index);
        created.data.set("containerId", containerId);
        this.index.set(containerId, created.id);
    }

    /**
     * Marks a container as in the trash, or takes it out again. Only the container named — the
     * subtree beneath it follows in SQL, as it always has, and writing the flag onto every descendant
     * would make a restore depend on nobody having touched one of them in between.
     */
    setDeleted(containerId: string, deletedAt: string | null): void {
        const node = this.node(containerId);
        if (!node) {
            return;
        }
        node.data.set("deletedAt", deletedAt);
    }

    /**
     * Takes a container out of this document entirely, with its subtree. For a container leaving this
     * ACL root — a move into another one, or a hard delete — and for nothing else. A trashed
     * container stays; see {@link setDeleted}.
     */
    detach(containerId: string): void {
        const node = this.node(containerId);
        if (!node) {
            return;
        }
        for (const descendant of descendants(node)) {
            this.index.delete(idOf(descendant) ?? "");
        }
        this.index.delete(containerId);
        this.tree.delete(node.id);
    }

    /** Every container in the document, the root included, in no particular order. */
    placements(): ContainerPlacement[] {
        const result: ContainerPlacement[] = [];
        for (const node of this.tree.getNodes({ withDeleted: false })) {
            const containerId = idOf(node);
            if (containerId === undefined) {
                // A node with no container id is a node some other peer half-wrote. Skipping it is
                // right: the reconciler decides what SQL should say, and it can only say it about
                // containers it can name.
                continue;
            }
            result.push(this.placementFor(node, containerId));
        }
        return result;
    }

    /**
     * One container's placement, found through the id map rather than by listing the document.
     *
     * This used to be `placements().find(...)`, which walked every node in the document — calling
     * `fractionalIndex()` and three `data.get()`s on each — to answer a question about one of them.
     * Every create pays for this call once, to read back the sort key it has just written, so the
     * cost of adding a container grew with the size of the whole ACL root: 41ms of it at eight
     * thousand nodes, against 0.1ms for the Loro write it was reading back.
     */
    placementOf(containerId: string): ContainerPlacement | undefined {
        const node = this.node(containerId);
        return node === undefined ? undefined : this.placementFor(node, containerId);
    }

    /**
     * Shared by both, so the listing and the single lookup cannot drift into disagreeing about what a
     * placement is.
     */
    private placementFor(node: LoroTreeNode<ContainerTreeData>, containerId: string): ContainerPlacement {
        const deletedAt = node.data.get("deletedAt");
        return {
            containerId,
            parentId: containerId === this.rootContainerId ? null : (idOf(node.parent()) ?? null),
            sortKey: node.fractionalIndex() ?? unorderedSortKey,
            deletedAt: typeof deletedAt === "string" ? deletedAt : null
        };
    }
}

function idOf(node: LoroTreeNode<ContainerTreeData> | undefined): string | undefined {
    const value = node?.data.get("containerId");
    return typeof value === "string" ? value : undefined;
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
