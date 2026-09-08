/**
 * Dropping one container from the local copy — the response cache and the offline index both.
 *
 * ### Why this is a module rather than four lines in `main.ts`
 *
 * It was four lines in `main.ts`, and three of the four kinds of row it is supposed to delete
 * survived every sweep for a whole release. Nothing in `packages/desktop/test` can import `main.ts`
 * — it opens Electron on the first line — so the only code that knew *which* rows a forgotten
 * container leaves behind was the code no test could call. Moved here, with the store passed in, it
 * is ordinary and testable, which is the difference between the sweep being right and looking right.
 *
 * ### What has to go, and where it lives
 *
 * | | |
 * |---|---|
 * | `/api/containers/<id>` | the row, an exact path |
 * | `/api/containers/<id>/children`, `?after=…`, `/text`, `/blobs`, `/crdt?kind=…` | below the prefix |
 * | `/api/blobs/<blob>/content?containerId=<id>` | **not** below the prefix, and the only rows here measured in megabytes |
 * | `crdt:<kind>:<id>` and its update log | **not a URL at all**, so no prefix reaches it |
 *
 * And the index beside it: the index is what offline search reads, the cache is what an offline
 * *open* reads, so forgetting one and not the other leaves either a searchable row that opens
 * nothing or a body nothing can find.
 */

/** The half of `LocalStore` this needs, so a test can hand it a map. */
export interface ForgetfulStore {
    forget(path: string): void;
    pathsUnder(prefix: string): string[];
    blobsFor(containerId: string): string[];
}

/**
 * The half of `LocalDocuments` this needs.
 *
 * The document was the fourth kind of row and the one no prefix could reach: it is stored under
 * `crdt:<kind>:<id>` rather than under a URL, so every sweep since this became a module left it
 * behind. Since a document is now exempt from the size limit as well — see `LocalStore.enforce` —
 * "left behind" means for ever, on a machine whose copy is meant to be a mirror of what the account
 * can read.
 */
export interface ForgetfulPeer {
    forget(containerId: string): void;
}

/** The half of `Projection` this needs. Absent when the copy is off, which is not an error. */
export interface ForgetfulIndex {
    forget(containerId: string): Promise<void>;
}

/**
 * Called from two places: the socket, when the server says a container has gone, and the walk's
 * sweep at the end of a full pass, for everything that went while this machine was not listening.
 */
export function forgetContainer(
    containerId: string,
    store: ForgetfulStore | undefined,
    index: ForgetfulIndex | undefined,
    peer?: ForgetfulPeer
): void {
    void index?.forget(containerId).catch(() => undefined);
    peer?.forget(containerId);
    if (!store) {
        return;
    }
    store.forget(`/api/containers/${containerId}`);
    for (const path of store.pathsUnder(`/api/containers/${containerId}/`)) {
        store.forget(path);
    }
    for (const path of store.blobsFor(containerId)) {
        store.forget(path);
    }
}
