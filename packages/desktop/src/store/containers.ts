import { randomUUID } from "node:crypto";
import { ContainerTree } from "@note/container-model";
import type { Logger } from "../logger.js";
import type { Outbox } from "./outbox.js";
import type { LocalStore } from "./store.js";
import type { LocalDocuments } from "../sync/documents.js";

/**
 * Making, renaming, moving and deleting a container with no server (ADR 0046).
 *
 * Reading offline is the copy answering ([ADR 0041](../../docs/adr/0041-the-local-copy.md)); editing a
 * document offline is the peer holding it ([ADR 0042](../../docs/adr/0042-the-peer-in-the-middle.md)).
 * **Structure** is the third one, and until this it was the hole in the middle: a person offline could
 * write in a note and could not make one.
 *
 * It works because two other things were built first, neither of them for this:
 *
 * - [ADR 0040](../../docs/adr/0040-the-containment-tree-is-a-movable-tree.md) made the containment
 *   tree a CRDT, so where a container sits is something two disconnected machines can disagree about
 *   and converge on. The tree document rides the same socket as every other, so the peer already
 *   carries it.
 * - [ADR 0045](../../docs/adr/0045-a-copy-you-can-live-on.md) let a caller choose a container's id,
 *   for the restore. That is exactly what a container made offline needs: it has to have an id the
 *   moment it exists, because the tree document and every embed pointing at it are written with one.
 *
 * So what is queued is not an intent, it is the **call** — `POST /api/containers` with the id already
 * decided. When it is finally made, the row appears where the tree document already says it is.
 *
 * ### What is answered to the window
 *
 * A container DTO built here, and the shell cannot tell the difference — which is the point, because
 * the alternative is every view in the product learning about a second kind of container. It is
 * written into the copy under the same path the server's answer would have had, so the next read
 * finds it.
 */

export interface OfflineContainer {
    id: string;
    type: string;
    pluginId: string;
    parentId: string | null;
    sortKey: string;
    title: string;
    icon: string | null;
    color: string | null;
    ownerId: string;
    config: Record<string, unknown> | null;
    linkTo: string | null;
    hasChildren: boolean;
    permission: string;
    createdAt: string;
    updatedAt: string;
    deletedAt: string | null;
}

export class OfflineContainers {
    constructor(
        private readonly store: LocalStore,
        private readonly documents: LocalDocuments,
        private readonly outbox: Outbox,
        private readonly log: Logger
    ) {}

    /**
     * Makes one, in the tree document and in the copy, and queues the call that will make the row.
     *
     * The parent's ACL root is where the tree document is, and offline that is not something this
     * machine can resolve — it has no ACL. The **root of the parent's own document** is used instead:
     * whichever tree document this peer already holds the parent in. A parent in no document at all
     * means the placement cannot be recorded, and the container is still made — it will land wherever
     * the server puts it, which is under the parent it names.
     */
    create(request: { type: string; parentId: string; title: string; icon: string | null }): OfflineContainer {
        const id = randomUUID();
        const now = new Date().toISOString();
        const parent = this.read(request.parentId);

        const container: OfflineContainer = {
            id,
            type: request.type,
            pluginId: this.pluginFor(request.type),
            parentId: request.parentId,
            sortKey: this.place(request.parentId, id) ?? "zzz",
            title: request.title,
            icon: request.icon,
            color: null,
            ownerId: parent?.ownerId ?? "",
            config: null,
            linkTo: null,
            hasChildren: false,
            // The optimistic answer, for the same reason the peer gives one (ADR 0042): a local copy
            // is for working on, and the server's refusal — if there is one — is what the shell shows
            // when the queued call is finally made.
            permission: "admin",
            createdAt: now,
            updatedAt: now,
            deletedAt: null
        };

        this.remember(container);
        this.outbox.add({
            method: "POST",
            path: "/api/containers",
            payload: {
                id,
                type: request.type,
                parentId: request.parentId,
                title: request.title,
                icon: request.icon
            },
            label: `New ${request.type}`,
            containerId: id
        });
        this.log.info({ id, type: request.type }, "made a container with no server");
        return container;
    }

    /** A rename. Not structural, so the tree document has nothing to say about it — only the queue. */
    update(containerId: string, patch: { title?: string; icon?: string | null }): OfflineContainer | undefined {
        const existing = this.read(containerId);
        if (!existing) {
            return undefined;
        }
        const updated: OfflineContainer = {
            ...existing,
            ...(patch.title !== undefined && { title: patch.title }),
            ...(patch.icon !== undefined && { icon: patch.icon }),
            updatedAt: new Date().toISOString()
        };
        this.remember(updated);
        this.outbox.add({
            method: "PATCH",
            path: `/api/containers/${containerId}`,
            payload: patch,
            label: "Rename",
            containerId
        });
        return updated;
    }

    /**
     * A move. **Written to the tree document and not queued**, because the document is what decides
     * where a container sits (ADR 0040): when the peer reconnects, the server's mirror writes the
     * columns from it. Queueing a `POST /move` as well would be the same change made twice, by two
     * mechanisms that can disagree.
     */
    move(containerId: string, parentId: string, index: number | undefined): OfflineContainer | undefined {
        const existing = this.read(containerId);
        const docId = this.documentOf(parentId);
        if (!existing || !docId) {
            return undefined;
        }
        const doc = this.documents.open(docId, "tree");
        const tree = new ContainerTree(doc, docId);
        try {
            tree.place(containerId, parentId, index);
        } catch (error) {
            this.log.warn({ err: error, containerId }, "that move is not one the tree accepts");
            return undefined;
        }
        doc.commit();
        const updated: OfflineContainer = {
            ...existing,
            parentId,
            sortKey: tree.placementOf(containerId)?.sortKey ?? existing.sortKey,
            updatedAt: new Date().toISOString()
        };
        this.remember(updated);
        return updated;
    }

    /** The trash, which is a flag in the tree document and therefore also not queued. */
    remove(containerId: string): boolean {
        const docId = this.documentOf(containerId);
        if (!docId) {
            return false;
        }
        const doc = this.documents.open(docId, "tree");
        new ContainerTree(doc, docId).setDeleted(containerId, new Date().toISOString());
        doc.commit();
        this.store.forget(`/api/containers/${containerId}`);
        return true;
    }

    // --- internals --------------------------------------------------------------------------------

    /**
     * Which plugin owns a type, out of the container-type registry the copy holds.
     *
     * The shell resolves a view through that registry rather than through the row, so this is
     * belt-and-braces — but a row whose `pluginId` is empty is a row that reads as broken to anything
     * that does look, and the answer is one lookup away.
     */
    private pluginFor(type: string): string {
        const held = this.store.get("/api/container-types");
        if (!held) {
            return "";
        }
        try {
            const types = JSON.parse(held.body.toString("utf8")) as { type: string; pluginId: string }[];
            return types.find((candidate) => candidate.type === type)?.pluginId ?? "";
        } catch {
            return "";
        }
    }

    /** The copy's answer for one container, if it has one. */
    private read(containerId: string): OfflineContainer | undefined {
        const held = this.store.get(`/api/containers/${containerId}`);
        if (!held) {
            return undefined;
        }
        try {
            return JSON.parse(held.body.toString("utf8")) as OfflineContainer;
        } catch {
            return undefined;
        }
    }

    /** Writes it where the server's answer for it would have been, so the next read finds it. */
    private remember(container: OfflineContainer): void {
        this.store.put(`/api/containers/${container.id}`, {
            status: 200,
            contentType: "application/json",
            body: Buffer.from(JSON.stringify(container))
        });
    }

    /**
     * Which tree document holds a container, out of the ones this peer has.
     *
     * Offline there is no ACL to walk, so this asks the documents themselves: the one that has a node
     * for this container is the one it belongs to. Nothing else could answer, and this answers
     * exactly when the peer has the document — which is exactly when there is something to write.
     */
    private documentOf(containerId: string): string | undefined {
        for (const docId of this.documents.trees()) {
            if (new ContainerTree(this.documents.open(docId, "tree"), docId).has(containerId)) {
                return docId;
            }
        }
        return undefined;
    }

    private place(parentId: string, containerId: string): string | undefined {
        const docId = this.documentOf(parentId);
        if (!docId) {
            return undefined;
        }
        const doc = this.documents.open(docId, "tree");
        const tree = new ContainerTree(doc, docId);
        try {
            tree.place(containerId, parentId);
        } catch (error) {
            this.log.warn({ err: error, parentId }, "could not place a new container in the tree");
            return undefined;
        }
        doc.commit();
        return tree.placementOf(containerId)?.sortKey;
    }
}
