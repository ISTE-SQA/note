import type { LocalOrigin } from "../origin.js";
import type { Session } from "../session.js";
import type { LocalStore } from "../store/store.js";
import { Backfill } from "../store/backfill.js";
import { PluginAssets } from "../store/plugin-assets.js";
import type { PermissionRefresh } from "../store/permission-refresh.js";
import { AccessSweep, ownCheckedKey } from "../store/access-sweep.js";
import { forgetUntracedSources } from "../store/forget.js";
import type { LocalDocuments } from "../sync/documents.js";
import { backgroundAllowed } from "./network.js";
import { app, copy, forgetContainer } from "./state.js";

/**
 * The copy's background work (ADRs 0041, 0102, 0103): the "Everything" walk, the access sweep and
 * the plugins' own code, each built over the open copy and run on its own timer.
 *
 * A module of its own because it is the part of the copy that runs by itself rather than when a
 * window or the socket asks, and its timers and gates are the whole of how it decides to.
 */

/** What the plugin copier last did about the registry: its watermark in the store. */
const pluginAssetsKey = "plugin-assets";

/**
 * The copy's background work, on its timers: the "Everything" walk, the access sweep, and the
 * plugins' own code (ADRs 0041, 0102, 0103) — and what starts them again at once.
 */
export function startBackground(
    held: Session,
    openedStore: LocalStore,
    docs: LocalDocuments,
    attachedTo: LocalOrigin,
    permissionRefresh: PermissionRefresh
): void {
    /** Whether a pass has run to the end since this copy was opened. See `consider` below. */
    let walkedThisLaunch = false;
    /**
     * The "Everything" walk (ADR 0041), when that is the setting.
     *
     * Considered on a timer rather than started once, for the same reason the updater waits: it goes
     * through the proxy carrying the window's own bearer, and at launch the window has not made a
     * request yet. A pass that finds no credential stops without a watermark, so the next tick picks
     * it up — and a pass that finished recently is left alone rather than re-walked, which is what
     * makes a frequent tick free.
     *
     * **One pass per launch is not "recently".** See `consider`.
     */
    copy.backfill = newBackfill(openedStore, docs, attachedTo, () => {
        walkedThisLaunch = true;
    });
    /*
     * And what no frame can carry: a share withdrawn, or a container moved out of one, while this
     * machine was not connected (ADR 0103). In every mode, because every one of them keeps pushed
     * rows — "Everything" is about bodies, not about who may read what.
     *
     * "Nothing" included (2026-12-14, M10). It keeps no answers, but the push still fills the rows and
     * the search index, and the window reads them while connected (ADR 0135): the window's own
     * catch-up after a reconnect is this process's `containersSince`, applied to the copy and then
     * forwarded (`sync/gateway.ts`), so a window in "Nothing" cannot do without the rows. Unswept, a
     * withdrawn share stayed in exactly the mode whose settings line says nothing stays.
     */
    copy.accessSweep = newAccessSweep(openedStore, permissionRefresh);
    const consider = (): void => {
        if (held.policy().mode !== "all" || !backgroundAllowed()) {
            return;
        }
        const last = copy.backfill?.completedAt();
        /*
         * The six-hour gate, and the one launch it does not apply to.
         *
         * It is right for a window that has been open all day, and wrong for the moment this app
         * starts — the one moment it is *known* to have missed whatever happened while it was
         * closed. Somebody who makes a page in the browser, opens the app, sees it in the sidebar
         * (the shell is online, so that came from the server), and then finds the settings line's
         * item count unmoved and the page blank offline is watching this gate, not a copy that is
         * working. The walk skips every body it already holds, so a pass over a copy that is
         * already current is the listings and the documents and nothing else.
         *
         * Gated on a pass having *finished* rather than on a tick having happened, because the
         * first tick of a launch is very often the one where the window has not signed in yet and
         * there is nothing to ask with. That stands down without a watermark, and this is what
         * lets the next tick pick it up.
         */
        if (walkedThisLaunch && last && Date.now() - Date.parse(last) < 6 * 60 * 60 * 1000) {
            return;
        }
        copy.backfill?.start();
    };
    // Every minute rather than every ten. A pass that stood down — no signed-in window yet, at
    // launch — writes no watermark, so this tick is what picks it back up; ten minutes of a
    // settings panel saying it is waiting, when the window signed in nine minutes ago, is its
    // own bug report. The tick costs nothing while a pass runs or one finished recently.
    setTimeout(consider, 20_000).unref?.();
    copy.backfilling = setInterval(consider, 60_000);
    copy.backfilling.unref?.();

    /*
     * The plugins' own code (ADR 0102).
     *
     * On **every** setting that keeps anything, not only "Everything": the walk above copies
     * content, and this copies the machinery that draws it. A document copied without the
     * document plugin's chunks is a container that cannot be opened, which is the same as not
     * having copied it.
     *
     * Its own timer, and a slow one. A pass that finds the registry where it left it asks nothing
     * of anything (ADR 0102), and one that finds it moved asks for fifteen fingerprints — so the
     * cost of asking often is nearly zero, and the answer only changes when a plugin is installed
     * or upgraded, so there is no reason to ask often either. Five minutes picks up an upgrade
     * while somebody is still at the machine.
     */
    copy.pluginAssets = newPluginAssets(openedStore, attachedTo);
    const copyPlugins = (): void => {
        if (held.policy().mode === "nothing" || !backgroundAllowed()) {
            return;
        }
        void copy.pluginAssets?.run();
    };
    // What a connection that stops being metered — or a person who allows it — starts again at once,
    // rather than at the next tick of three timers.
    copy.resumeBackground = () => {
        consider();
        copyPlugins();
        copy.gateway?.askAgain();
    };
    setTimeout(copyPlugins, 25_000).unref?.();
    copy.copyingPlugins = setInterval(copyPlugins, 5 * 60_000);
    copy.copyingPlugins.unref?.();
}

/** The "Everything" walk over this copy (ADR 0041); `walked` is called each time a pass runs to the end. */
function newBackfill(
    openedStore: LocalStore,
    docs: LocalDocuments,
    attachedTo: LocalOrigin,
    walked: () => void
): Backfill {
    return new Backfill({
        warm: (path) => attachedTo.warm(path),
        // Not `warm` with a flag: see `LocalOrigin.peek` for the release that flag spent being dropped.
        peek: (path) => attachedTo.peek(path),
        held: (path) => attachedTo.held(path),
        keep: (path, contentType, body) => attachedTo.keep(path, contentType, body),
        store: openedStore,
        documents: docs,
        log: app.log,
        // What the change feed's removals drop. See `forgetContainer`.
        forget: forgetContainer,
        // And what a withdrawn share drops, which is the one disappearance no feed reports.
        levelsKnown: async (containerIds) => copy.projection?.markManyListed(containerIds),
        descendants: async (containerId) => (await copy.projection?.descendants(containerId)) ?? [containerId],
        // A share appeared: a picture that traced to nothing this account could read may trace now.
        accessGained: () => {
            const forgotten = forgetUntracedSources(openedStore);
            app.log.info({ forgotten }, "let go of blob sources that named nothing, after a share appeared");
        },
        // What the windows hear of a page the walk copied: nothing while the socket is up, because the
        // push has told them already; a catch-up frame while it is not. See `SyncGateway.relayWalked`.
        copied: (page) => void copy.gateway?.relayWalked(page),
        // And of a share gained or withdrawn, which no frame carried. See `SyncGateway.relaySharesMoved`.
        sharesMoved: (forgotten) => void copy.gateway?.relaySharesMoved(forgotten),
        // Only the ends of a pass: `report` fires on every request, and a line per request in
        // the log would be the copy's own noise drowning out everything it was copying past.
        onProgress: (progress) => {
            if (progress.state === "done") {
                walked();
                // A pass that finished reached the server, which behind a proxy that refuses WebSockets
                // is the only sign there will ever be. See `AccessSweep.walked`.
                void copy.accessSweep?.walked().catch((error: unknown) => {
                    app.log.warn({ err: error }, "could not check what this account may still read");
                });
            }
            if (progress.state !== "running") {
                app.log.info({ ...progress }, "the local copy's pass ended");
            }
        }
    });
}

/** The reconnect's access sweep over what this copy holds (ADR 0103). See `store/access-sweep.ts`. */
function newAccessSweep(openedStore: LocalStore, permissionRefresh: PermissionRefresh): AccessSweep {
    return new AccessSweep({
        online: () => copy.gateway?.online ?? false,
        shares: async () => copy.backfill?.reconcileSharesNow(),
        held: async () => (copy.copyAccount ? ((await copy.model?.notOwnedBy(copy.copyAccount.id)) ?? []) : []),
        verify: async (ids) => (await permissionRefresh.verify(ids)) ?? false,
        owned: async () => (copy.copyAccount ? ((await copy.model?.ownedBy(copy.copyAccount.id)) ?? []) : []),
        // Failed items too: a create the server refused is still the only copy of what was written.
        // Except a failed delete — it was meant to go, and the server saying it is not there agrees.
        owed: () =>
            new Set(
                (copy.outbox?.all() ?? [])
                    .filter((item) => !(item.state === "failed" && item.method === "DELETE"))
                    .map((item) => item.containerId)
            ),
        ownCheckedAt: {
            read: () => {
                const at = Number(openedStore.meta(ownCheckedKey));
                return Number.isFinite(at) && at > 0 ? at : undefined;
            },
            write: (at) => openedStore.setMeta(ownCheckedKey, String(at))
        },
        log: app.log
    });
}

/** The copier of the plugins' own code (ADR 0102), with its prune and its watermark in the store. */
function newPluginAssets(openedStore: LocalStore, attachedTo: LocalOrigin): PluginAssets {
    return new PluginAssets({
        warm: (path) => attachedTo.warm(path),
        holds: (path) => attachedTo.holds(path),
        // What the prune reads and writes. The store is the only thing that knows which files of a
        // bundle are still here after five upgrades; the platform is the only thing that knows which
        // of them are still wanted.
        stored: (prefix) => openedStore.pathsUnder(prefix),
        forget: (path) => openedStore.forget(path),
        // The socket is told when the plugins change, so nothing here has to go and look.
        version: () => copy.gateway?.registryVersion,
        // Development checks every file; a shipped app trusts the fingerprints. `isPackaged` is the
        // honest test for "this is a checkout": `npm run desktop:dev` runs through the Electron CLI
        // and rebuilds its plugins all day, and NOTE_PLUGIN_VERIFY is the same lever for an installed
        // app whose copy is suspected of having lost something.
        verify: () => !app.host.isPackaged || process.env.NOTE_PLUGIN_VERIFY === "1",
        watermark: {
            read: () => openedStore.meta(pluginAssetsKey),
            write: (value) => openedStore.setMeta(pluginAssetsKey, value)
        },
        log: app.log
    });
}
