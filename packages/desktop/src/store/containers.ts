import { randomUUID } from "node:crypto";
import { ContainerTree } from "@note/container-model";
import type { Container, UpdateContainerRequest } from "@note/protocol";
import type { Logger } from "../logger.js";
import type { Outbox } from "./outbox.js";
import type { Projection } from "./projection.js";
import type { LocalStore } from "./store.js";
import type { LocalDocuments } from "../sync/documents.js";

/**
 * Making, renaming, moving and deleting a container with no server (ADR 0042).
 *
 * Reading offline is the copy answering ([ADR 0041](../../docs/adr/0041-the-local-copy-holds-what-the-server-answered-sealed-at-rest.md)); editing a
 * document offline is the peer holding it ([ADR 0042](../../docs/adr/0042-the-desktop-app-is-a-peer-in-the-middle-with-an-outbox.md)).
 * **Structure** is the third one, and until this it was the hole in the middle: a person offline could
 * write in a note and could not make one.
 *
 * It works because two other things were built first, neither of them for this:
 *
 * - [ADR 0003](../../docs/adr/0003-the-containment-tree-is-a-movable-tree.md) made the containment
 *   tree a CRDT, so where a container sits is something two disconnected machines can disagree about
 *   and converge on. The tree document rides the same socket as every other, so the peer already
 *   carries it.
 * - [ADR 0045](../../docs/adr/0045-a-copy-you-can-live-on-can-seed-a-new-server.md) let a caller choose a container's id,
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

/**
 * Making, renaming, moving and deleting containers with no server (ADR 0042): the copy changed
 * at once and the call queued.
 */
export class OfflineContainers {
    /**
     * The projection is optional and, where it is present, **not** optional to keep in step.
     *
     * Every write below has always gone into the response cache under the URL the server's answer
     * would have had. Since the model answers container reads first (`store/model.ts`), a write that
     * reached only the cache is a write the next read cannot see: a container made offline would be
     * absent from its parent's listing, which is the exact bug `putInParentListing` exists to fix,
     * one layer down. So both, always, and this class is the reason `Projection.apply` is public.
     */
    constructor(
        private readonly store: LocalStore,
        private readonly documents: LocalDocuments,
        private readonly outbox: Outbox,
        private readonly log: Logger,
        private readonly projection?: Projection,
        /**
         * The rows, for the questions the response cache can no longer answer (ADR 0135).
         *
         * Everything here used to find a container by reading `GET /api/containers/:id` back out of
         * the cache, because that is how it got there: the shell fetched it. The shell does not fetch
         * it any more — it reads its own copy, filled by the push — so for any container this machine
         * did not itself create, that cache is **empty**.
         *
         * The consequence was quiet and bad. A container created offline takes its `ownerId` from its
         * parent, and with no parent to read it took `""` — which is not an id, so the row the
         * platform's own schema describes is one this row is not. The window then dropped the whole
         * frame carrying it, and a directory made on a train was simply absent after a reload.
         */
        private readonly model?: { get(containerId: string): Promise<Container | undefined> }
    ) {}

    /**
     * A container this machine holds, wherever it holds it: the cache first, then the rows.
     *
     * The cache answers for anything created or amended here, which is written under the URL the
     * server's answer would have had. The model answers for everything else, which since ADR 0135 is
     * most of it.
     */
    private async look(containerId: string): Promise<OfflineContainer | undefined> {
        const cached = this.read(containerId);
        if (cached) {
            return cached;
        }
        return (await this.model?.get(containerId)) as OfflineContainer | undefined;
    }

    /**
     * Makes one, in the tree document and in the copy, and queues the call that will make the row.
     *
     * The parent's root is where the tree document is, and offline that is not something this
     * machine can resolve — it has no ACL. The **root of the parent's own document** is used instead:
     * whichever tree document this peer already holds the parent in. A parent in no document at all
     * means the placement cannot be recorded, and the container is still made — it will land wherever
     * the server puts it, which is under the parent it names.
     */
    async create(request: {
        type: string;
        parentId: string;
        title: string;
        icon: string | null;
        /** Its first document, when the create carries one (ADR 0223). */
        crdt?: Uint8Array | undefined;
    }): Promise<OfflineContainer> {
        const id = randomUUID();
        const now = new Date().toISOString();
        const parent = await this.look(request.parentId);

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

        await this.remember(container);
        // The two answers the sidebar asks for next, which nothing used to write (ADR 0042). See
        // {@link putInParentListing}.
        await this.rememberChildren(id, []);
        await this.putInParentListing(container);
        if (request.crdt) {
            // As this peer's own work: a window that opens the container meanwhile finds it filled,
            // and it goes up as an update once the queued create has made the row. The queued call
            // below leaves it out, because the update is how it travels.
            this.documents.applyLocal(id, "content", request.crdt);
        }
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

    /**
     * A rename, a colour, a configuration. Not structural, so the tree document has nothing to say
     * about it — only the queue.
     *
     * **The configuration too**, which this used to leave out: it queued the whole request and wrote
     * only the title and icon here, so a change to what a container *says* — a chat draft marked as
     * being sent — went to the server later and was never true on this machine at all. The window
     * that made it held it in memory, and the first read of the draft from anywhere took it back.
     */
    async update(containerId: string, patch: UpdateContainerRequest): Promise<OfflineContainer | undefined> {
        const existing = await this.look(containerId);
        if (!existing) {
            return undefined;
        }
        const updated: OfflineContainer = {
            ...existing,
            ...(patch.title !== undefined && { title: patch.title }),
            ...(patch.icon !== undefined && { icon: patch.icon }),
            ...(patch.color !== undefined && { color: patch.color }),
            ...(patch.config !== undefined && { config: patch.config }),
            updatedAt: new Date().toISOString()
        };
        await this.remember(updated);
        await this.putInParentListing(updated);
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
     * where a container sits (ADR 0003): when the peer reconnects, the server's mirror writes the
     * columns from it. Queueing a `POST /move` as well would be the same change made twice, by two
     * mechanisms that can disagree.
     */
    async move(
        containerId: string,
        parentId: string,
        index: number | undefined
    ): Promise<OfflineContainer | undefined> {
        const existing = await this.look(containerId);
        const docId = this.documentOf(parentId);
        if (!existing || !docId) {
            return undefined;
        }
        let sortKey: string | undefined;
        let refused = false;
        /*
         * Through `edit`, not `open` — because this is a **write**, and the peer has to hear about it.
         *
         * It used to mutate the document in place and commit on it, which `LocalDocuments` never saw:
         * the change was not logged, was not counted as unsaved (so `flush()` on quit skipped it),
         * and was not marked as work the server has never had. A move made offline therefore did not
         * survive quitting the app, and would not have been sent even if it had.
         */
        this.documents.edit(docId, "tree", (doc) => {
            const tree = new ContainerTree(doc, docId);
            try {
                tree.place(containerId, parentId, index);
            } catch (error) {
                this.log.warn({ err: error, containerId }, "that move is not one the tree accepts");
                refused = true;
                return;
            }
            sortKey = tree.placementOf(containerId)?.sortKey;
        });
        if (refused) {
            return undefined;
        }
        const updated: OfflineContainer = {
            ...existing,
            parentId,
            sortKey: sortKey ?? existing.sortKey,
            updatedAt: new Date().toISOString()
        };
        await this.remember(updated);
        if (existing.parentId && existing.parentId !== parentId) {
            await this.dropFromListing(existing.parentId, containerId);
        }
        await this.putInParentListing(updated);
        return updated;
    }

    /**
     * The trash: a flag in the tree document, and therefore not queued — **when there is a document.**
     *
     * There often is not, and that was a plain refusal until it reached somebody as a 503 on a row
     * they had just made. The tree document arrives over the sync socket, so a peer holds one for a
     * root it has synced and none at all for a root it has not; and a container *created* offline
     * only got into a document if one for its parent was already here (see {@link create}, which goes
     * ahead regardless because a container that cannot be placed is still a container). Deleting one
     * of those had nowhere to write the flag, so it answered "this machine has no copy of that
     * container" about something the person was looking straight at.
     *
     * So the document is used where it exists, because it is the mechanism that converges (ADR 0003),
     * and the **outbox is the fallback where it does not** — the same shape `create` and the rename
     * already use, and no risk of the change being made twice, because the two cases are exclusive.
     * Either way the copy loses it now: the row has to go from the tree at once, or the gesture looks
     * like it failed.
     */
    async remove(containerId: string): Promise<boolean> {
        const existing = await this.look(containerId);
        const docId = this.documentOf(containerId);
        if (docId) {
            const deletedAt = new Date().toISOString();
            this.documents.edit(docId, "tree", (doc) => {
                new ContainerTree(doc, docId).setDeleted(containerId, deletedAt);
            });
        } else {
            /*
             * **Not conditional on the copy holding a row for it**, which is the trap this fell into
             * once already. A container the tree is showing usually has no row of its own here: the
             * sidebar drew it from its *parent's* listing, and one request answered for the whole
             * level. Requiring `existing` therefore refused exactly the rows a person is most likely
             * to delete — everything they did not make on this machine — and did it as a 503.
             *
             * The id is the whole of what the request needs. If the server does not have it either,
             * the 404 stops the item, which is the right end for a delete of something already gone.
             */
            this.outbox.add({
                method: "DELETE",
                // `null`, not `{}`: the route takes no body, and the courier sends one for anything
                // that is not null — which Fastify refuses outright for an empty JSON body.
                payload: null,
                path: `/api/containers/${containerId}`,
                label: `Delete ${existing?.title || existing?.type || "a container"}`,
                containerId
            });
        }
        this.store.forget(`/api/containers/${containerId}`);
        for (const path of this.store.pagesOf(`/api/containers/${containerId}/children`)) {
            this.store.forget(path);
        }
        // Out of the model as well, and by the same rule: the row has to go from the tree at once or
        // the gesture looks like it failed. `forget` takes the searchable row with it, which a
        // deleted container should also lose.
        await this.projection?.forget(containerId);
        if (existing?.parentId) {
            await this.dropFromListing(existing.parentId, containerId);
        }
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

    /**
     * The batch read routes, answered from what this machine already has (ADR 0107, 0059).
     *
     * **Why these cannot be `copy`.** The copy is keyed by the URL the shell asked with, and these two
     * carry their ids *in the query string* — a set assembled at render time out of whatever a view
     * happens to be drawing. `/api/containers/contents?ids=a,b,c` is a different key from
     * `?ids=a,b` and from `?ids=b,c`, so there is no URL a walk could fetch in advance that any later
     * render would ask for again. Classified `copy` they were an unconditional 503: a mail's
     * attachment cards said "Request failed with 503" and a RocketChat conversation drew no message
     * text at all, on a machine holding a complete copy of both.
     *
     * The rows are here either way, under the keys the walk *does* fill — `/api/containers/:id` for
     * each container and this peer's own documents for each body — so the answer is composed rather
     * than copied. An id this machine does not hold is **left out**, which is exactly what the server
     * does with an id the caller may not read: the shape of the answer already has a place for it.
     */
    batch(ids: readonly string[]): { items: OfflineContainer[] } {
        const items: OfflineContainer[] = [];
        for (const id of new Set(ids)) {
            const container = this.read(id);
            if (container) {
                items.push(container);
            }
        }
        return { items };
    }

    /** The same for bodies, out of the peer rather than the cache — see {@link batch}. */
    contents(ids: readonly string[]): { items: { id: string; text: string }[] } {
        const items: { id: string; text: string }[] = [];
        for (const id of new Set(ids)) {
            const text = this.content(id);
            if (text !== undefined) {
                items.push({ id, text });
            }
        }
        return { items };
    }

    /**
     * One container's markdown, as `GET /api/containers/:id/content` answers it.
     *
     * The server reads `doc.getText("content")` out of the CRDT for a writable type and answers `""`
     * for the rest; this peer holds that same document for every container the walk reached (ADR
     * 0042), so the two agree. A container whose document has never been here is `undefined` — not
     * an empty string, which would read as a container somebody had emptied.
     */
    content(containerId: string): string | undefined {
        if (!this.documents.has(containerId, "content")) {
            return undefined;
        }
        try {
            return this.documents.text(containerId);
        } catch (error) {
            this.log.debug({ err: error, containerId }, "could not read a document for a content read");
            return undefined;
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

    /**
     * A page of a container's children, as `/api/containers/:id/children` answers it.
     *
     * Only the two fields this file touches. The items are whole container DTOs — a listing's items
     * *are* containers, which is what lets the sidebar draw a level from one request — so what goes
     * in is an {@link OfflineContainer} and the shell cannot tell it from the server's.
     */
    private static readonly emptyPage = { items: [] as OfflineContainer[], nextCursor: null };

    /**
     * Puts a container into its parent's stored children listing, replacing any entry already there.
     *
     * **This is what makes a row appear.** Making one offline wrote the container under its own path
     * and nothing else, so the sidebar — which refetches the parent's children the moment it has
     * created something — was answered out of the copy with the listing from before, and the new row
     * was simply absent. It looked like the create had failed, and offline there is nothing to
     * refresh against that would ever have corrected it. Renaming and moving had the same hole one
     * step further on: the row came back with its old title the next time that level was loaded.
     *
     * The listing is paged, so the entry goes in the page that already holds it, or — for something
     * new — in the **last** page, which is where a container placed at the end of its parent belongs.
     * A parent with no stored listing at all gets one: an answer of "just this" is right, and beats
     * the 503 that a container the copy has never listed would otherwise get.
     */
    private async putInParentListing(container: OfflineContainer): Promise<void> {
        if (!container.parentId) {
            return;
        }
        const pages = this.pagesOf(container.parentId);
        if (pages.length === 0) {
            await this.rememberChildren(container.parentId, [container]);
            await this.markHasChildren(container.parentId, true);
            return;
        }
        const holder = pages.find((page) => page.items.some((item) => item.id === container.id));
        const target = holder ?? pages[pages.length - 1]!;
        target.items = holder
            ? target.items.map((item) => (item.id === container.id ? container : item))
            : [...target.items, container];
        this.writePage(target);
        await this.markHasChildren(container.parentId, true);
    }

    /** Takes it out again — a move to somewhere else, or the trash. */
    private async dropFromListing(parentId: string, containerId: string): Promise<void> {
        const pages = this.pagesOf(parentId);
        let left = 0;
        for (const page of pages) {
            const kept = page.items.filter((item) => item.id !== containerId);
            if (kept.length !== page.items.length) {
                page.items = kept;
                this.writePage(page);
            }
            left += page.items.length;
        }
        if (pages.length > 0) {
            await this.markHasChildren(parentId, left > 0);
        }
    }

    /** Every stored page of one container's children, in the order they were fetched. */
    private pagesOf(parentId: string): { path: string; items: OfflineContainer[]; nextCursor: unknown }[] {
        const pages = [];
        for (const path of this.store.pagesOf(`/api/containers/${parentId}/children`)) {
            const held = this.store.get(path);
            if (!held) {
                continue;
            }
            try {
                const page = JSON.parse(held.body.toString("utf8")) as {
                    items: OfflineContainer[];
                    nextCursor: unknown;
                };
                if (Array.isArray(page.items)) {
                    pages.push({ path, items: page.items, nextCursor: page.nextCursor ?? null });
                }
            } catch {
                // Not a listing this understands. Left exactly as it is: the copy is allowed to hold
                // something written by a version that knew more than this one.
            }
        }
        return pages;
    }

    private writePage(page: { path: string; items: OfflineContainer[]; nextCursor: unknown }): void {
        this.store.put(page.path, {
            status: 200,
            contentType: "application/json",
            body: Buffer.from(JSON.stringify({ items: page.items, nextCursor: page.nextCursor ?? null }))
        });
    }

    /**
     * The first page of a container's children, written where the server's answer would have been.
     *
     * Used for something just made, whose children are known to be none. Without it the pane that
     * opens on a new container asks for a listing the copy has never seen and is told 503 — which is
     * how a directory made offline came up saying it could not load its contents, the emptiest
     * possible container reporting a failure to be empty.
     */
    private async rememberChildren(containerId: string, items: OfflineContainer[]): Promise<void> {
        this.store.put(`/api/containers/${containerId}/children`, {
            status: 200,
            contentType: "application/json",
            body: Buffer.from(JSON.stringify({ ...OfflineContainers.emptyPage, items }))
        });
        // The model's half of the same statement: this level is known in full, which for something
        // just made is the claim that it is empty. See `database.ts` on `listed`.
        await this.projection?.markListed(containerId);
    }

    /** Keeps the parent's own DTO honest about whether it has anything in it — the chevron reads it. */
    private async markHasChildren(parentId: string, hasChildren: boolean): Promise<void> {
        const parent = await this.look(parentId);
        if (parent && parent.hasChildren !== hasChildren) {
            await this.remember({ ...parent, hasChildren });
        }
    }

    /** Writes it where the server's answer for it would have been, so the next read finds it. */
    private async remember(container: OfflineContainer): Promise<void> {
        this.store.put(`/api/containers/${container.id}`, {
            status: 200,
            contentType: "application/json",
            body: Buffer.from(JSON.stringify(container))
        });
        // Asserted: this row already holds every change made here (see `Projection.apply`).
        await this.projection?.apply([container as Container], { asserted: true });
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
        let sortKey: string | undefined;
        this.documents.edit(docId, "tree", (doc) => {
            const tree = new ContainerTree(doc, docId);
            try {
                tree.place(containerId, parentId);
            } catch (error) {
                this.log.warn({ err: error, parentId }, "could not place a new container in the tree");
                return;
            }
            sortKey = tree.placementOf(containerId)?.sortKey;
        });
        return sortKey;
    }
}
