/**
 * The platform's storage surface as every plugin sees it: containers and blobs.
 *
 * Both are single objects shared by reference by every plugin context, and neither depends on which
 * plugin or container is asking — what a plugin may reach is the server's to decide on each call — so
 * they are built once, here, apart from the per-plugin context that hands them out.
 */
import { blobContentUrl, blobSource, fetchBlobBytes, getBlob, setBlobSafety, uploadBlob } from "@/lib/blobs";
import { catchUpNudges, contentNudges } from "@/lib/catch-up-nudges";
import { connection } from "@/lib/connection";
import { logger } from "@/lib/logger";
import { sharedRead } from "@/lib/shared-read";
import { shellEvents } from "@/lib/shell-events";
import { api } from "@/state/auth";
import {
    containersById,
    dropContainer,
    ensureContainer,
    findContainers,
    listChildrenPage,
    placeWritten
} from "@/state/containers";
import type { BlobApi, ContainerApi } from "@note/plugin-api";
import type { Blob as BlobRecord } from "@note/protocol";

/** The containers half of the platform surface, one object handed to every plugin by reference. */
export const containerApi: ContainerApi = {
    /**
     * Deleted is **gone**, for a plugin as for everything else.
     *
     * The server keeps a soft-deleted row readable on purpose (restore, exports that outlive what they
     * exported, `state/containers.ts`), which is right for the shell's own trash and wrong as an answer
     * to a plugin asking "does this container exist?". The calendar answered "yes, that invitation is
     * this event of yours" for an event somebody had deleted, and the message drew a broken box.
     */
    /*
     * **Out of the shell's own store, and only then off the wire** (ADR 0135, 0103).
     *
     * This object is handed to every plugin by reference, so where it reads from is the transport for
     * all of them at once — and it was a round trip *per call*, with no cache anywhere, while the
     * shell beside it already held the row and was being kept current by the push. A calendar drawing
     * thirty entries asked thirty times for containers the window had in memory.
     *
     * `ensureContainer` is the shell's own reader and carries the rule with it: a soft-deleted row is
     * readable on purpose and is not a container anybody may be handed, so it throws rather than
     * returning one. That check used to be duplicated here and is now where it belongs.
     */
    get: (id) => ensureContainer(id),
    /**
     * Listings stay a request, deliberately (ADR 0135).
     *
     * A level is ordered by the platform's collation and paged by a keyset cursor on it, and answering
     * this from memory would mean another implementation of that order next to the server's SQL. The
     * rows a page carries are cached, so a later lookup by id finds them.
     */
    children: (id, options) => listChildrenPage(id, options ?? {}),
    /**
     * **One read each, answered by whoever holds the text** (ADR 0135) — a desktop window's copy when
     * it holds every document asked about, the server otherwise.
     *
     * A document that changes afterwards is announced once it settles, and reaches a plugin as an
     * `onChanged` with `change: "content"`: that is the moment to read again, rather than a second
     * read behind every answer or a timer. The same question asked twice at once is one request.
     */
    content: (id) =>
        sharedRead(
            `content:${id}`,
            async () => (await api.readContent(id)).text,
            (text) => text
        ),
    contents: (ids) =>
        sharedRead(
            `contents:${[...ids].join(",")}`,
            async () => (await api.readContents(ids)).texts,
            (texts) => new Map(texts)
        ),
    /**
     * The same store first, then **one** batch for whatever is left.
     *
     * The store lookup happens for the whole set before anything is fetched, deliberately: asking per
     * id — even through a helper that reads the cache first — turns a set of thirty into thirty
     * requests the moment the cache is cold, which is the shape this method exists to avoid (ADR
     * 0059). A set is also allowed to come back short: the batch route answers with what the caller
     * may read, so "not yours" is an id missing from the map rather than an error.
     */
    // Soft-deleted rows are left out, the same rule `ensureContainer` keeps, applied to the set.
    many: (ids) => findContainers(ids),
    /**
     * **The four writes put their answer into the store**, rather than leaving it to the socket.
     *
     * Each of these answers with the authoritative row, and the shell's own equivalents have always
     * placed it (`state/containers.ts`, `placeWritten`). `/table` in a document is the case that found
     * the gap: the embed it writes in the same keystroke asks about the container before the frame
     * lands, and must find it.
     *
     * `remove` is the same bargain from the other side: the row is gone for this window the moment
     * the platform says so, exactly as the shell's own delete does it.
     */
    async create(request) {
        const created = await api.createContainer(request);
        placeWritten(created);
        return created;
    },
    async update(id, patch) {
        const updated = await api.updateContainer(id, patch);
        placeWritten(updated);
        return updated;
    },
    async move(id, request) {
        const previousParentId = containersById.get(id)?.parentId ?? null;
        const moved = await api.moveContainer(id, request);
        placeWritten(moved, previousParentId);
        return moved;
    },
    async remove(id) {
        await api.deleteContainer(id);
        dropContainer(id);
    },
    /**
     * Fails **closed**. A network error, a container the platform cannot find, a plugin asking about
     * something it may not read: none of those are permission to mount a possible loop. The caller
     * leaves a link instead, which is a slightly smaller thing than what was asked for rather than a
     * document that hangs the tab.
     */
    async canEmbed(containerId, targetId) {
        try {
            return await api.canEmbed(containerId, targetId);
        } catch (error) {
            logger.warn("could not check whether an embed would recurse", containerId, targetId, error);
            return false;
        }
    },
    async search(query, options) {
        const response = await api.search(
            {
                q: query,
                ...(options?.types && { type: options.types }),
                ...(options?.container && { container: options.container }),
                limit: options?.limit ?? 10
            },
            options?.signal
        );
        return response.hits.map((hit) => ({ id: hit.containerId, type: hit.type, title: hit.title }));
    },
    /**
     * The other search door (ADR 0062), handed to the plugin as-is.
     *
     * No re-shaping here on purpose: an upstream hit is not a container and must not be made to look
     * like one on the way through. `search` above flattens the index's answer into `FoundContainer`
     * because there every hit *is* a container; here half of them are not, and the half that are say
     * so by carrying a `containerId`.
     */
    async searchUpstream(containerId, query, options) {
        return api.searchUpstream(containerId, { q: query, limit: options?.limit ?? 20 }, options?.signal);
    },
    async mirror(containerId, locator, upstreamId) {
        const answer = await api.mirrorUpstream(containerId, { locator, ...(upstreamId && { upstreamId }) });
        return answer.containerId;
    },
    /**
     * **Still the nudge, on purpose** (ADR 0103).
     *
     * The shell itself stopped listening for `containerChanged` when the server started pushing rows:
     * a nudge says only that *something* changed, so the only thing to do with one is ask what, and
     * the row makes that unnecessary. This one stays because it is a **published contract**. Its
     * shape — an id, a parent and a word for the kind of change — is what plugins are written
     * against, and the word is the part the push does not carry: a row says what a container is now,
     * not whether it was created, moved or restored to get there.
     *
     * The server sends both, so nothing here is stale — and it sends them **in that order**, the row
     * first (ADR 0103). That matters here and nowhere else in the shell: the listener below is the
     * one consumer of the nudge that is left, and what it wakes is a plugin that answers by reading
     * the copy `state/containers.ts` fills from those very rows. `applyPushed` is synchronous and
     * this listener is on the same `connection.on` fan-out, so a row that arrived first has been
     * applied by the time this runs. When a plugin API version comes along that can carry the row,
     * this is where it changes.
     */
    onChanged(listener) {
        return connection.on((message) => {
            if (message.channel === "system" && message.type === "containerChanged") {
                listener({
                    containerId: message.containerId,
                    parentId: message.parentId,
                    change: message.change
                });
            } else if (message.channel === "sync" && message.type === "containers") {
                // What changed while the desktop app's socket was down, which comes as rows alone —
                // and every document whose text changed, live or caught up (ADR 0135).
                for (const nudge of [
                    ...catchUpNudges(message),
                    ...contentNudges(message, (id) => containersById.get(id)?.parentId ?? null)
                ]) {
                    listener(nudge);
                }
            }
        });
    }
};

/**
 * Bytes in object storage, as a plugin sees them (ADR 0005). Every call names the container the blob
 * is reached through, and no S3 credential is reachable from any of them.
 *
 * `bytes` is the one with no counterpart a plugin could write itself: the access token lives in this
 * module's `api` and never crosses the plugin boundary, so a PDF renderer that has to *parse* a file
 * borrows the shell's credentials for one fetch. Everything a browser fetches on its own goes to
 * `contentUrl` and is authenticated by the media cookie instead.
 */
export const blobApi: BlobApi = {
    upload: (containerId, file, options) => uploadBlob(api, file, { ...options, containerId }),
    list: (containerId) => api.listContainerBlobs<BlobRecord[]>(containerId),
    get: (blobId, containerId) => getBlob(api, blobId, containerId),
    contentUrl: (blobId, containerId, options) => blobContentUrl(blobId, containerId, options),
    bytes: (blobId, containerId, options) => fetchBlobBytes(api, blobId, containerId, options),
    exportedFrom: (blobId, containerId) => blobSource(api, blobId, containerId),
    /**
     * Announced as well as performed. Nothing on the sync channel carries a blob's safety flag — it
     * belongs to the bytes, not to a container — so every view that has already fetched the row is
     * holding a stale answer the instant this returns, and there is usually more than one of them on
     * screen: a picture's own pane, the card in the document that embeds it, the attachment on the
     * message it came in on. See `ShellEventMap["blob.safetyChanged"]`.
     */
    async setSafety(blobId, containerId, safety) {
        const blob = await setBlobSafety(api, blobId, containerId, safety);
        shellEvents.emit("blob.safetyChanged", { blobId, safety: blob.safety });
        return blob;
    }
};

/**
 * The same announcement for a change made in **another** of this person's windows or devices, or by
 * somebody else who shares a container holding the file, which the server pushes
 * (`notify/blobSafetyChanged`, 2026-12-14) to whoever may read one of its homes. This window's own
 * change arrives here too; a view that already shows the answer ignores it.
 */
connection.on((message) => {
    if (message.channel === "notify" && message.type === "blobSafetyChanged") {
        shellEvents.emit("blob.safetyChanged", { blobId: message.blobId, safety: message.safety });
    }
});
