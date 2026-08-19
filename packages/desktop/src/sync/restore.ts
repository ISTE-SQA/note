import type { Logger } from "../logger.js";
import type { StoredContainer } from "../store/snapshot.js";

/**
 * Seeding a fresh installation from a local copy (ADR 0045).
 *
 * The server is not coming back. There is a new one, empty, with an admin account on it, and this
 * machine has everything this person could read. What follows is a push, through the **ordinary API**
 * — no direct database access, no special route, the same guard as everything else (CLAUDE.md §4.2).
 *
 * Two decisions carry it:
 *
 * - **Ids are preserved.** Every embed, reference and link in this product *is* an id; a restore that
 *   renumbered would come back as a tree full of broken cards. That is why `POST /api/containers`
 *   learned to take one (ADR 0045).
 * - **Structure first, then documents.** A container has to exist before anything can be written into
 *   it, and a parent has to exist before its children. Once the rows are there, the documents go up
 *   the way every other edit does: this machine is a peer, it subscribes, and the server is told what
 *   it is missing (ADR 0042). There is no second write path to get wrong.
 *
 * It is **resumable and idempotent**: a container that is already there is left alone, and a
 * restore that was interrupted is restarted by running it again. Restoring tens of gigabytes over a
 * home connection will be interrupted.
 */

export interface RestoreProgress {
    created: number;
    skipped: number;
    failed: { id: string; reason: string }[];
    total: number;
}

export interface RestoreOptions {
    /** Where to push. A fresh installation with an account on it and nothing in it. */
    serverUrl: string;
    token: string;
    containers: readonly StoredContainer[];
    /** Where a container with no parent in the snapshot goes: the new instance's own root. */
    rootId: string;
    log: Logger;
    /** Called after each container, so a dialog can show a bar rather than a spinner. */
    onProgress?: (progress: RestoreProgress) => void;
    /** Told about each container that now exists, so its document can be pushed up after. */
    onRestored?: (containerId: string) => void;
}

export async function restore(options: RestoreOptions): Promise<RestoreProgress> {
    const { serverUrl, token, rootId, log } = options;
    const byId = new Map(options.containers.map((container) => [container.id, container]));
    const ordered = order(options.containers, byId);
    const progress: RestoreProgress = { created: 0, skipped: 0, failed: [], total: ordered.length };

    for (const container of ordered) {
        // A parent that is not in the snapshot — because it was somebody else's, or because it was
        // never fetched — means this container has nowhere of its own to go. The new instance's root
        // is where it goes instead, which is a flatter tree than the old one and is not a lost
        // container.
        const parentId = container.parentId && byId.has(container.parentId) ? container.parentId : rootId;
        if (container.id === rootId) {
            continue;
        }

        try {
            const response = await fetch(new URL("/api/containers", serverUrl), {
                method: "POST",
                headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
                body: JSON.stringify({
                    id: container.id,
                    type: container.type,
                    parentId,
                    title: container.title,
                    icon: container.icon
                })
            });

            if (response.ok) {
                progress.created += 1;
                options.onRestored?.(container.id);
            } else if (response.status === 409) {
                // Already there: a restore that was interrupted and started again. Its document is
                // still pushed, because "the row exists" says nothing about what is in it.
                progress.skipped += 1;
                options.onRestored?.(container.id);
            } else {
                progress.failed.push({ id: container.id, reason: `The server answered ${response.status}.` });
            }
        } catch (error) {
            progress.failed.push({ id: container.id, reason: (error as Error).message });
        }
        options.onProgress?.(progress);
    }

    log.info(
        { created: progress.created, skipped: progress.skipped, failed: progress.failed.length },
        "restored a copy into a server"
    );
    return progress;
}

/**
 * Parents before children, and a cycle broken rather than followed.
 *
 * The snapshot is a set of rows harvested from cached answers, so it is not guaranteed to be a tree —
 * a container whose parent was never seen is normal, and a loop is not impossible if two answers
 * disagreed. Both are handled by giving up on the chain rather than by recursing into it.
 */
function order(containers: readonly StoredContainer[], byId: Map<string, StoredContainer>): StoredContainer[] {
    const done = new Set<string>();
    const result: StoredContainer[] = [];

    const visit = (container: StoredContainer, seen: Set<string>): void => {
        if (done.has(container.id) || seen.has(container.id)) {
            return;
        }
        seen.add(container.id);
        const parent = container.parentId === null ? undefined : byId.get(container.parentId);
        if (parent) {
            visit(parent, seen);
        }
        if (!done.has(container.id)) {
            done.add(container.id);
            result.push(container);
        }
    };

    for (const container of containers) {
        visit(container, new Set());
    }
    return result;
}
