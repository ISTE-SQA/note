import type { SyncContainers } from "@note/protocol";
import type { Session } from "../session.js";
import type { LocalStore } from "../store/store.js";
import { batchWithPendingEdits } from "../store/pending-edits.js";
import { pushedPosition, pushSince, rememberPush } from "../store/watermarks.js";
import type { PermissionRefresh } from "../store/permission-refresh.js";
import type { LocalDocuments } from "../sync/documents.js";
import { SyncGateway } from "../sync/gateway.js";
import { app, copy, forgetContainer } from "./state.js";

/**
 * The copy's socket (ADR 0042, 0103): the gateway built over an open copy — what a welcome sets
 * going, where the registry's version is kept — and each pushed batch of containers applied to it.
 *
 * A module of its own because it is the copy's read path from the server, and the order of the
 * steps in a batch (rows, then the gone, then the position) is a contract of its own.
 */

/** What the plugin registry was at when the socket last said. */
const registryVersionKey = "plugin-registry-version";

/**
 * The peer in the middle's socket (ADR 0042): online state for the windows, and the container,
 * blob, registry and launch-read pushes into the copy.
 */
export function newGateway(
    held: Session,
    docs: LocalDocuments,
    openedStore: LocalStore,
    permissionRefresh: PermissionRefresh
): SyncGateway {
    return new SyncGateway({
        session: held,
        documents: docs,
        log: app.log,
        // The window's socket ends in this process, so it is open whether or not there is a
        // server and the shell cannot tell the difference from where it stands. This is the only
        // way it ever finds out.
        onChange: (online) => {
            app.host.broadcast("note:server-changed", online);
            if (online) {
                /*
                 * **What was queued goes now**, not at the courier's next sweep, up to fifteen seconds
                 * later: until it does, a message sent with no server says it is waiting on a
                 * connection the app has just told everybody it has. The welcome is also when the
                 * courier has a token at all — it is the socket's.
                 */
                void copy.courier?.drain();
                /*
                 * A welcome is the one moment this machine knows it has been away, and a revoke or a
                 * move made while it was away is pushed to nobody (ADR 0103). Not awaited, and bounded
                 * inside — see `store/access-sweep.ts` for what it costs.
                 */
                void copy.accessSweep?.connected().catch((error: unknown) => {
                    app.log.warn({ err: error }, "could not check what this account may still read");
                });
            }
        },
        // The live half of ADR 0103: a container deleted while this app is running leaves the copy
        // now, rather than at whatever full pass next happens to notice it is gone.
        onContainerGone: (containerId) => forgetContainer(containerId),
        /*
         * The container read path (ADR 0103): one frame out per connection, batches in.
         *
         * The push resumes from its **own** mark, floored by the walk's — see `store/watermarks.ts`
         * for why those are two questions rather than one. A machine that filled its copy over HTTP
         * and then reconnects continues from where that got to; one that holds nothing asks for
         * everything and is answered from the ACL-scoped scan.
         */
        containers: {
            since: () => pushSince(openedStore),
            asHeld: (rows) => (copy.outbox ? batchWithPendingEdits(rows, copy.outbox.pendingEdits()) : rows),
            apply: (batch) => applyPushed(batch, openedStore, permissionRefresh)
        },
        // What those containers hold, over the same socket (ADR 0103). Its presence is what asks
        // for the files at all — an installation with no copy passes nothing here and is sent
        // nothing, which is what a browser tab already is.
        blobs: copy.blobCopy,
        // Kept beside the copy rather than in the session file: it describes what is in the
        // store, and it dies with the store's contents (see `LocalStore.clear`).
        registryVersion: {
            read: () => {
                const written = Number(openedStore.meta(registryVersionKey));
                return Number.isInteger(written) && written >= 0 ? written : undefined;
            },
            write: (version) => {
                openedStore.setMeta(registryVersionKey, String(version));
                // Called only when the number actually moved, which makes it the one moment
                // there is anything to do: a plugin was installed, upgraded, enabled or
                // disabled. The timer below is then only a safety net for a socket that never
                // connected, rather than the way this is normally noticed.
                void copy.pluginAssets?.run();
            }
        },
        // The launch reads the origin answers from the copy, kept level by the socket (ADR 0135).
        // Through the origin because the store is keyed by the URL a window asks with.
        launchReads: {
            refresh: (read) => app.origin?.refreshLaunchRead(read) ?? Promise.resolve(false)
        }
    });
}

/**
 * One pushed frame of containers into the copy (ADR 0103): rows applied, the gone forgotten, the
 * unreadable re-asked, documents adopted, and the push's position written last.
 */
async function applyPushed(
    batch: SyncContainers,
    openedStore: LocalStore,
    permissionRefresh: PermissionRefresh
): Promise<void> {
    if (typeof batch.total === "number") {
        copy.pushTotal = batch.total;
    }
    const live = batch.rows.filter((row) => !row.deletedAt);
    // Before the write, because afterwards the level it replaced is gone. See
    // `store/permission-refresh.ts`.
    const moved = await permissionRefresh.changed(live).catch(() => [] as string[]);
    await copy.projection?.apply(live);
    if (moved.length > 0) {
        void permissionRefresh.refresh(moved).catch((error: unknown) => {
            app.log.warn({ err: error }, "could not read a shared subtree again");
        });
    }
    for (const row of batch.rows) {
        // Truthiness, not `!== null`: a row is in the trash when it says so, and a field
        // an older server did not send is not a deletion.
        if (row.deletedAt) {
            forgetContainer(row.id);
        }
    }
    for (const id of batch.removed) {
        forgetContainer(id);
    }
    /*
     * Containers a move or a withdrawn share took out of what this account reads
     * (ADR 0103). Not `removed`: they still exist, and something beneath one may still be
     * readable through another grant — so the id is forgotten and what was held beneath it
     * is asked about again, through the ACL. Ids this copy never held cost nothing.
     *
     * Not awaited: it is a request, and the batch in front of it must not wait on one.
     */
    if (batch.unreadable && batch.unreadable.length > 0) {
        void permissionRefresh.withdraw(batch.unreadable).catch((error: unknown) => {
            app.log.warn({ err: error }, "could not apply what this account may no longer read");
        });
    }
    for (const document of batch.documents) {
        copy.gateway?.adopt(document.containerId, document.kind);
    }
    /*
     * **A live frame is somebody's change, and says nothing about where this copy stands**
     * (ADR 0103). It is sent to every connected reader the moment a container changes,
     * with `watermark: 0` and `complete: true` for the installed apps that read those two
     * fields unconditionally — so taking them at face value reset this copy's mark to
     * zero, which cost a full ACL-scoped copy on every reconnect, and marked every level
     * listed on the strength of one row.
     *
     * Its rows, removals and unreadable ids are applied above like any other frame. Only
     * the position is not this frame's to give.
     */
    const position = pushedPosition(batch);
    if (!position) {
        return;
    }
    /*
     * **The push's watermark last, and only what was actually applied.**
     *
     * Written per batch rather than at the end, so a connection that drops half way
     * through a first copy has still made progress and the next one continues. Written
     * after the rows, so a crash in between costs a repeat rather than a gap — every
     * operation above is idempotent, and the copy would rather do a batch twice than
     * never.
     */
    rememberPush(openedStore, position.watermark);
    if (position.complete) {
        /*
         * Level with the server, so every level this copy holds is known in full — the
         * same claim `Backfill.copyEverything` makes and for the same reason (ADR 0135,
         * 0103). It is true because the set is closed: the copy holds every container
         * this account can read, so it holds every child of every one of them.
         *
         * **The whole copy, not this frame's rows** — `complete` rides the last frame of
         * the last page, so marking `batch.rows` marked the final few hundred and left
         * every level before them refusing offline.
         */
        await copy.projection?.markEveryLevelListed();
    }
}
