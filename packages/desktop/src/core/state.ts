import type { Host } from "../core.js";
import type { Logger } from "../logger.js";
import type { LocalOrigin, RunningOrigin } from "../origin.js";
import type { Session } from "../session.js";
import type { ShellSource } from "../shell-source.js";
import type { Sealer } from "../store/crypto.js";
import type { LocalStore } from "../store/store.js";
import type { Outbox } from "../store/outbox.js";
import type { Backfill } from "../store/backfill.js";
import type { PluginAssets } from "../store/plugin-assets.js";
import type { OfflineContainers } from "../store/containers.js";
import type { LocalDatabase } from "../store/database.js";
import type { ContainerModel } from "../store/model.js";
import type { AccessSweep } from "../store/access-sweep.js";
import type { PermissionRefresh } from "../store/permission-refresh.js";
import type { BlobCopy } from "../store/blob-copy.js";
import type { Projection } from "../store/projection.js";
import type { LocalSearch } from "../store/search.js";
import type { Snapshots } from "../store/snapshot.js";
import type { Courier } from "../sync/courier.js";
import type { LocalDocuments } from "../sync/documents.js";
import type { SyncGateway } from "../sync/gateway.js";
import { forgetContainer as forgetOne } from "../store/forget.js";

/**
 * What the core holds, once per process (see `core.ts` for why there is only ever one): the host and
 * the parts `startCore` made, in {@link app}, and the parts of the account's copy that is open, in
 * {@link copy}.
 *
 * A module of its own because the core's functions live in several modules — the copy, its socket,
 * its background work, the settings — and they share this state rather than each keeping some: every
 * module reads and writes these two objects, so there is one store, one gateway, one of everything.
 */

/** What `startCore` set up: the host it was given, and the parts that exist whether or not a copy does. */
interface CoreApp {
    host: Host;
    log: Logger;
    session: Session | undefined;
    origin: LocalOrigin | undefined;
    running: RunningOrigin | undefined;
    shellSource: ShellSource | undefined;
}

/** The host and the process's parts. `host` and `log` are set first thing in `startCore`; nothing reads them before. */
export const app: CoreApp = {
    host: undefined as unknown as Host,
    log: undefined as unknown as Logger,
    session: undefined,
    origin: undefined,
    running: undefined,
    shellSource: undefined
};

/** The open copy's parts (ADR 0041, 0042), all undefined while no copy is open. */
interface CopyParts {
    store: LocalStore | undefined;
    gateway: SyncGateway | undefined;
    documents: LocalDocuments | undefined;
    outbox: Outbox | undefined;
    search: LocalSearch | undefined;
    database: LocalDatabase | undefined;
    projection: Projection | undefined;
    model: ContainerModel | undefined;
    blobCopy: BlobCopy | undefined;
    /**
     * The denominator the **push** learned, kept because the walk may never learn one of its own.
     *
     * Both paths fill the same copy and a person watching a bar should not be able to tell which is
     * running, so whichever hears the number first reports it. The walk's own is preferred when it has
     * one — it comes from the same place — and this is what covers a copy the push filled.
     *
     * Cleared with the copy it describes: it is a fact about one account's set of readable containers.
     */
    pushTotal: number | undefined;
    /** Starts the background work again; set while a copy is open. */
    resumeBackground: (() => void) | undefined;
    snapshots: Snapshots | undefined;
    offlineContainers: OfflineContainers | undefined;
    backfill: Backfill | undefined;
    /** The reconnect's access sweep (ADR 0103). Built with the copy, and asked at every welcome. */
    accessSweep: AccessSweep | undefined;
    /** What a share change or a withdrawal reads again (ADR 0103). Kept to stop its retry when the copy closes. */
    permissionRefresh: PermissionRefresh | undefined;
    backfilling: ReturnType<typeof setInterval> | undefined;
    pluginAssets: PluginAssets | undefined;
    copyingPlugins: ReturnType<typeof setInterval> | undefined;
    courier: Courier | undefined;
    /** The store's key, when the operating system will hold one. Absent means no local copy, ever. */
    sealer: Sealer | undefined;
    /** Whose copy is open (ADR 0112). Undefined while nobody is signed in, or there is no keyring. */
    copyAccount: { id: string; email: string } | undefined;
}

/** The open copy, written by `copy.ts` and `background.ts` as it opens and closes. */
export const copy: CopyParts = {
    store: undefined,
    gateway: undefined,
    documents: undefined,
    outbox: undefined,
    search: undefined,
    database: undefined,
    projection: undefined,
    model: undefined,
    blobCopy: undefined,
    pushTotal: undefined,
    resumeBackground: undefined,
    snapshots: undefined,
    offlineContainers: undefined,
    backfill: undefined,
    accessSweep: undefined,
    permissionRefresh: undefined,
    backfilling: undefined,
    pluginAssets: undefined,
    copyingPlugins: undefined,
    courier: undefined,
    sealer: undefined,
    copyAccount: undefined
};

/** Milliseconds since this process started, for the launch's own log lines. See `main.ts`. */
export function sinceLaunch(): number {
    return Math.round(process.uptime() * 1000);
}

/** {@link forgetOne}, against this process's copy. See `store/forget.ts` for what it drops and why. */
export function forgetContainer(containerId: string): void {
    forgetOne(containerId, copy.store, copy.projection, copy.documents);
}
