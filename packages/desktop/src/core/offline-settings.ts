import type { BackfillProgress } from "../store/backfill.js";
import type { LocalStore, OfflinePolicy } from "../store/store.js";
import { byType, type LocalStorageReport } from "../store/usage.js";
import { otherCopies } from "./copy-directories.js";
import { applyAway, backgroundAllowed, meteredNow } from "./network.js";
import { app, copy } from "./state.js";
import { restoreReport } from "./survival.js";

/**
 * The offline settings (ADR 0041, 0163, 0211): the policy and the metered switch, changed and acted
 * on at once, and the report the settings panel polls — what the copy holds, by type, and what it is
 * doing about it.
 *
 * A module of its own because it is the bridge's `note:offline` answer from end to end, and the
 * storage breakdown it carries keeps a cache of its own.
 */

/**
 * The walk's progress, with a denominator from whichever half of the copy knows one.
 *
 * The walk learns it from `firstCopy` and the push from its own frames; they are the same number
 * from the same place (`readableSet`), and a copy filled by one should not report differently from a
 * copy filled by the other. Absent from both against a server too old to send it, and absent stays
 * absent — a shell that is handed a zero draws a copy of nothing.
 */
function withTotal(
    progress: BackfillProgress,
    completedAt: string | undefined
): BackfillProgress & { completedAt: string | undefined } {
    const total = progress.total ?? copy.pushTotal;
    return { ...progress, ...(total !== undefined && { total }), completedAt };
}

/**
 * What the copy holds by container type (ADR 0163), at most once every half minute.
 *
 * The settings panel polls `note:offline` every two seconds, so this is held for half a minute at
 * a time: a breakdown that old is as true as a storage figure needs to be. Keyed by the store, so
 * a change of account never shows the last account's numbers.
 *
 * Both halves of it used to be a pass over everything — a scan of the store, and then the id of
 * every container in the copy sent into PGlite as one array — which is tens of milliseconds on a
 * small copy and seconds of the main process on the large one this is for. The store now keeps
 * its sums as the rows arrive (`LocalStore.held`), and the types below are asked for once each.
 */
let measured: { store: LocalStore; at: number; report: LocalStorageReport } | undefined;
let measuring: Promise<LocalStorageReport | undefined> | undefined;
/**
 * What type each container is, remembered between measurements.
 *
 * A container's type is fixed when it is made, so this is a fact that cannot go stale — and
 * without it every measurement sent **every container id in the copy** into PGlite as one array
 * parameter, twice a minute for as long as the panel was open. Ids it has no answer for are asked
 * about again: that is a copy mid-walk, and the index learning the row later is the ordinary case.
 * Keyed by the store so a change of account starts again.
 */
let typeOf: { store: LocalStore; types: Map<string, string> } | undefined;
const measureStorage = (): Promise<LocalStorageReport | undefined> => {
    const current = copy.store;
    if (!current) {
        return Promise.resolve(undefined);
    }
    if (measured?.store === current && Date.now() - measured.at < 30_000) {
        return Promise.resolve(measured.report);
    }
    measuring ??= (async () => {
        try {
            const held = current.held();
            if (typeOf?.store !== current) {
                typeOf = { store: current, types: new Map() };
            }
            const known = typeOf.types;
            const asking = held.containers.map((container) => container.containerId).filter((id) => !known.has(id));
            if (copy.database && asking.length > 0) {
                const rows = await copy.database.query<{ id: string; type: string }>(
                    "select id::text as id, type from container where id = any($1::uuid[])",
                    [asking]
                );
                for (const row of rows) {
                    known.set(row.id, row.type);
                }
            }
            const report = byType(held, known);
            measured = { store: current, at: Date.now(), report };
            return report;
        } catch (error) {
            // Absent, which the panel says as "cannot say" — never a breakdown of zeroes.
            app.log.warn({ err: error }, "could not break the local copy down by type");
            return undefined;
        } finally {
            measuring = undefined;
        }
    })();
    return measuring;
};

/**
 * The offline settings, changed when `next` says to — a policy, or the metered switch on its own —
 * and in any case reported, with what the copy holds and what it is doing about it. A `next` that
 * is neither is refused with `{ ok: false }` and changes nothing.
 */
export async function offline(next: unknown): Promise<unknown> {
    // The metered switch travels on the same call, on its own: `{ meteredSync: true }` changes it and
    // nothing else (ADR 0211). A shell only offers it when the answer below carries `metered`.
    if (next && typeof next === "object" && "meteredSync" in next && !("mode" in next)) {
        setMeteredSync(next as { meteredSync?: unknown });
    } else if (next !== undefined) {
        const policy = parsePolicy(next);
        if (!policy) {
            return { ok: false, message: "That is not an offline setting." };
        }
        applyPolicy(policy);
    }
    return offlineReport();
}

/** The metered switch changed, and the background work started or stopped to match. */
function setMeteredSync(next: { meteredSync?: unknown }): void {
    const allowed = next.meteredSync === true;
    const was = backgroundAllowed();
    app.session?.setMeteredSync(allowed);
    app.host.broadcast("note:offline-changed");
    if (!was && backgroundAllowed()) {
        copy.resumeBackground?.();
    } else if (was && !backgroundAllowed()) {
        copy.backfill?.stop("The connection is metered, so it stopped where it was.");
    }
    applyAway();
}

/** A new offline policy, applied at once: the store's limit, the walk, the files and the plugins. */
function applyPolicy(policy: OfflinePolicy): void {
    app.session?.setPolicy(policy);
    // Applied at once rather than on the next tick of the timer: somebody who has just turned
    // the local copy off means now, and somebody who has just lowered the limit wants the
    // disk back.
    copy.store?.enforce(policy);
    // And the walk, which is the other half of the same immediacy: somebody who has just
    // asked for everything is watching the settings line to see it start.
    if (policy.mode === "all" && backgroundAllowed()) {
        copy.backfill?.start();
        // And the files, which are the socket's half of the same immediacy (ADR 0103). The
        // listings arrive with the rows, and the rows are asked for once per connection — so
        // a copy switched on mid-connection has to ask again or wait for a reconnection that
        // may be days away.
        copy.gateway?.askAgain();
    } else {
        copy.backfill?.stop("The setting changed, so it stopped where it was.");
    }
    // The plugins' code follows the same immediacy, in both directions: turning the copy on
    // starts fetching it now rather than in five minutes, and turning it off has already
    // thrown it away with everything else.
    if (policy.mode !== "nothing" && backgroundAllowed()) {
        void copy.pluginAssets?.run();
    }
}

/** What {@link offline} answers with: the setting, what it has cost, and what the copy is doing. */
async function offlineReport(): Promise<unknown> {
    return {
        ok: true,
        policy: app.session?.policy() ?? null,
        // Reported so the settings dialog can show what the setting has actually cost.
        usage: copy.store?.size() ?? { bytes: 0, rows: 0 },
        available: copy.sealer !== undefined,
        // Whose copy is open, and how many other accounts keep one here (ADR 0112).
        account: copy.copyAccount ?? null,
        others: otherCopies(app.host.userData),
        // What the copy is doing about it, so "Everything" is visibly a thing that happens
        // rather than a checkbox that goes quiet.
        backfill: copy.backfill ? withTotal(copy.backfill.progress(), copy.backfill.completedAt()) : null,
        // And the plugins' own code, which is the half that decides whether what was copied can
        // be *opened* with no server (ADR 0102).
        plugins: copy.pluginAssets ? copy.pluginAssets.progress() : null,
        // A restore in flight, if there is one. A field added to an IPC answer after 1.0.0 is
        // optional for ever — an older shell simply does not draw it (CLAUDE.md, "Releasing") —
        // and the fields here are 1.0.0's own, which every shell that can load at all expects.
        restore: restoreReport(),
        // The files, which are a different question from the rows (ADR 0103): a copy holding
        // every container and none of their images is one that looks finished and cannot draw a
        // thing. Absent in an app older than the field, and the panel says so rather than zero.
        files: copy.blobCopy?.progress(),
        // And the *other* code check: the shell's own. It is reported here rather than through
        // `note:info`, which is asked once, because this is the answer a panel polls — and where
        // the shell comes from is a thing that moves during a launch, not a fact about it.
        shell: app.shellSource?.report() ?? null,
        // What that copy holds by container type (ADR 0163), for Settings → Storage. Absent when it
        // could not be measured, which the panel says rather than drawing zeroes.
        storage: await measureStorage(),
        // Whether background copying may use a metered connection, and whether this one is (ADR 0211).
        // `now` is null where the platform cannot say. Absent in an app older than the switch, and a
        // shell that finds it absent does not offer it.
        metered: { allowed: app.session?.meteredSync() === true, now: meteredNow(), paused: !backgroundAllowed() }
    };
}

/** The wire shape of an offline setting, checked rather than trusted: it arrives from the renderer. */
function parsePolicy(value: unknown): OfflinePolicy | undefined {
    if (typeof value !== "object" || value === null) {
        return undefined;
    }
    const mode = (value as { mode?: unknown }).mode;
    if (mode === "nothing" || mode === "all") {
        return { mode };
    }
    if (mode === "recent") {
        const limit = (value as { limitBytes?: unknown }).limitBytes;
        return typeof limit === "number" && limit > 0 ? { mode: "recent", limitBytes: Math.floor(limit) } : undefined;
    }
    return undefined;
}
