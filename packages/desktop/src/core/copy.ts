import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { match, url } from "@note/protocol";
import type { Session } from "../session.js";
import { loadKey, type Sealer } from "../store/crypto.js";
import { LocalStore } from "../store/store.js";
import { Outbox } from "../store/outbox.js";
import { OfflineContainers } from "../store/containers.js";
import { LocalDatabase } from "../store/database.js";
import { ContainerModel, filterFieldsIn } from "../store/model.js";
import { PermissionRefresh } from "../store/permission-refresh.js";
import { BlobCopy } from "../store/blob-copy.js";
import { Projection } from "../store/projection.js";
import { excerptTypesIn, LocalSearch } from "../store/search.js";
import { Snapshots } from "../store/snapshot.js";
import { LocalUploads } from "../store/uploads.js";
import { Courier } from "../sync/courier.js";
import { LocalDocuments } from "../sync/documents.js";
import { socketCaller } from "../sync/upstream-calls.js";
import { startBackground } from "./background.js";
import { adoptLegacyCopy, copyDirectory } from "./copy-directories.js";
import { newGateway } from "./copy-socket.js";
import { backgroundAllowed, networkAllowed } from "./network.js";
import { app, copy, forgetContainer, sinceLaunch } from "./state.js";

/**
 * One account's copy (ADRs 0041, 0042, 0112): the key it is sealed with, and the store, documents,
 * database, outbox and courier opened over it and attached to the origin — and closed again, in the
 * order the parts depend on one another, when another account signs in or the app quits.
 *
 * A module of its own because opening and closing are mirrors of each other and every part they
 * make is in `state.ts`'s {@link copy}; the socket and the background work it starts are in
 * `copy-socket.ts` and `background.ts`.
 */

/**
 * Loads the copy's key from the keyring and opens the copy for whoever `current` says is signed in,
 * swapping it when another account signs in; leaves `sealer` undefined when there is no keyring.
 */
export function prepareCopy(current: Session): void {
    // The local copy (ADR 0041). Absent when the operating system offers no keyring to hold its key:
    // the app then runs online-only, which is a refusal rather than a silent downgrade of the one
    // thing somebody asked for when they chose to keep a copy.
    copy.sealer = loadKey(app.host.box, current.storeKey(), (value) => app.session!.rememberStoreKey(value));
    if (!copy.sealer) {
        app.log.warn("no OS keyring; this machine keeps no local copy");
    }
    /*
     * And it belongs to an account (ADR 0112). It is opened for whoever the session says is signed
     * in — now, when a launch remembers somebody, or at the sign-in that first says who — and when a
     * different account signs in on this installation the open copy is closed and that account's is
     * opened instead. The closed one is not deleted: it is still its owner's copy, and a backup is
     * the second thing a copy is for (ADR 0045).
     */
    const remembered = current.user();
    if (copy.sealer && remembered) {
        openCopy({ id: remembered.id, email: remembered.email });
    } else if (copy.sealer) {
        app.log.info("nobody is signed in yet; the local copy opens at sign-in");
    }
    current.onUserChanged((user) => {
        if (!copy.sealer || copy.copyAccount?.id === user.id) {
            return;
        }
        if (copy.copyAccount) {
            app.log.info(
                { from: copy.copyAccount.email, to: user.email },
                "another account signed in; swapping the local copy"
            );
        }
        void closeCopy();
        openCopy({ id: user.id, email: user.email });
    });
    current.onSignedOut(() => detachOnSignOut());
}

/**
 * The session ended — a sign-out, or a refresh the server refused (2026-12-14, M11) — so the copy is
 * closed and detached from the origin.
 *
 * It used to close only when a different account signed in, so after a sign-out the window, a script
 * still loaded in it or anybody at the machine went on reading the account's copy through the origin.
 * Nothing on disk is touched: the copy is still its owner's, unsent work included, and opens again at
 * their next sign-in — `Session` forgets the user with the session, so even the same account signing
 * back in is a change of user.
 */
function detachOnSignOut(): void {
    if (!copy.copyAccount) {
        return;
    }
    app.log.info({ account: copy.copyAccount.email }, "the session ended; closing the local copy");
    void closeCopy()?.catch((error: unknown) => app.log.warn({ err: error }, "the local copy did not close cleanly"));
}

/**
 * Opens one account's copy and everything that lives on it (ADRs 0041 and 0042),
 * and attaches it to the origin. The mirror of {@link closeCopy}.
 */
function openCopy(account: { id: string; email: string }): void {
    const openingAt = Date.now();
    const origin = app.origin;
    if (!copy.sealer || !app.session || !origin) {
        return;
    }
    const userData = app.host.userData;
    const dir = copyDirectory(userData, account.id);
    adoptLegacyCopy(userData, dir);
    // This account's only, like the session file: the copy is sealed, but the directory names say which
    // accounts have used this machine. `local/` and `accounts/` are made here too when they are new.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    copy.copyAccount = account;
    const held = app.session;
    const key = copy.sealer;

    const store = new LocalStore(join(dir, "store.sqlite"), key, app.log);
    copy.store = store;

    // The peer in the middle (ADR 0042). It needs somewhere to keep documents, so it exists only
    // where the local copy does — an installation that keeps nothing forwards the socket instead, and
    // is exactly as offline-capable as a browser tab, which is what "nothing" means.
    const documents = new LocalDocuments(store, app.log);
    copy.documents = documents;
    const opened = openDatabase(dir, key, held, store, documents);
    const openedStore = store;
    const permissionRefresh = newPermissionRefresh();
    copy.permissionRefresh = permissionRefresh;
    copy.blobCopy = newBlobCopy(held);
    const gateway = newGateway(held, documents, openedStore, permissionRefresh);
    copy.gateway = gateway;
    const { uploads, queued } = openOutbox(dir, key, held, openedStore, documents, opened);
    origin.attachCopy({
        store,
        gateway,
        search: opened.search,
        projection: opened.projection,
        model: opened.model,
        containers: copy.offlineContainers,
        uploads,
        forget: forgetContainer,
        outbox: {
            queue: queued,
            // Which actions may wait is the plugin's declaration, read from the registry the
            // shell has already fetched — which the local copy is holding, so this works with no
            // server, which is the only time it is asked.
            deferrable: (pluginId, action) => deferrableActions(pluginId).includes(action)
        }
    });

    startBackground(held, openedStore, documents, origin, permissionRefresh);
    app.log.info(
        { account: account.email, dir, ms: Date.now() - openingAt, sinceLaunchMs: sinceLaunch() },
        "opened the local copy"
    );
}

/**
 * The copy's database, the projection that fills it, the model and the index that read it — opened
 * off the launch path — and the snapshots beside them. The three readers are returned as well as
 * kept, for the parts of {@link openCopy} that are built from them.
 */
function openDatabase(
    dir: string,
    key: Sealer,
    held: Session,
    openedStore: LocalStore,
    docs: LocalDocuments
): { projection: Projection; model: ContainerModel; search: LocalSearch } {
    /**
     * The local copy's database (ADR 0041), and the index that lives in it.
     *
     * Started here and **not awaited**, and on **a thread of its own** (ADR 0041). Not awaiting it
     * was never enough: PGlite runs where it is constructed, and an open that replays a log after an
     * unclean exit is seconds of Postgres on whatever thread that is — which here was the one serving
     * the window its shell. Nothing on the launch path searches, and every query waits for the open.
     */
    // The copy's directory, not a file: the database is a Postgres datadir whose blocks are sealed
    // (ADR 0041), and it knows the two names inside it — the one it uses and the one it imports from.
    const database = new LocalDatabase(dir, key, app.log, { thread: true });
    copy.database = database;
    const projection = new Projection(database, openedStore, docs, app.log);
    copy.projection = projection;
    const model = new ContainerModel(database, () => filterFieldsIn(copy.store?.get("/api/container-types")));
    copy.model = model;
    const search = new LocalSearch(database, () => excerptTypesIn(copy.store?.get("/api/container-types")));
    copy.search = search;
    // A document's text moving is a row that needs reading again. The listing half comes through
    // the proxy; this is the half the CRDT peer owns.
    docs.onChanged((containerId) => copy.projection?.touched(containerId));
    void database
        .open()
        .then(async ({ loaded }) => {
            if (!loaded) {
                // Nothing came back from disk: a first launch, a discarded checkpoint, or a copy
                // that was filled before this database existed. The harvest is the only thing
                // that finds those, and it is a walk over the cache rather than a request.
                await copy.projection?.rebuild();
            }
        })
        .catch((error: unknown) => {
            // An index that will not come up is a search that has to go to the server, which is
            // what happened before any of this existed. It is not a reason to refuse to start.
            app.log.error({ err: error }, "the local database could not be opened; searching needs the server");
        });
    copy.snapshots = new Snapshots(openedStore, docs, held, app.log, model);
    return { projection, model, search };
}

/** Re-reads what a share change moved, and verifies what this copy holds is still readable (ADR 0103). */
function newPermissionRefresh(): PermissionRefresh {
    /*
     * A share changed above rows this copy holds (ADR 0103). The server re-sends the one container the
     * grant is on; this notices its level moved and reads again what is beneath it.
     */
    return new PermissionRefresh({
        held: (ids) => copy.model!.permissions(ids),
        descendants: async (containerId) => (await copy.projection?.descendants(containerId)) ?? [],
        fetch: async (path) => app.origin?.peek(path),
        apply: async (rows) => copy.projection?.apply(rows),
        // What a batch answer leaves out is not readable any more (ADR 0132, 0103), and a row this
        // copy holds that is not readable any more is one it must not keep.
        forget: forgetContainer,
        // And the windows are told, as the server would have told them had it known.
        forgotten: (ids) => copy.gateway?.relayUnreadable(ids),
        log: app.log
    });
}

/** The files half of the copy's read path, fed over the gateway's socket (ADR 0103). */
function newBlobCopy(held: Session): BlobCopy {
    /*
     * The files half of the read path (ADR 0103). It writes through the proxy's own `keep`, which is
     * what puts a listing in front of the projection and a body under the URL the shell asks at —
     * `origin` is attached below and exists by the time anything arrives, because nothing arrives
     * before a socket is welcomed.
     */
    return new BlobCopy({
        wanted: () => held.policy().mode === "all" && backgroundAllowed(),
        holds: (paths) => app.origin?.holdsAll(paths) ?? new Set<string>(),
        keep: (path, contentType, body, encoding) => app.origin?.keep(path, contentType, body, encoding),
        ask: (items) => copy.gateway?.askForBlobs(items) ?? false,
        // From the listings already on disk, which is what lets a connection pick up a copy an
        // earlier one did not finish. `model` reads the projection's own table.
        listed: (after, limit) => copy.model!.listedBlobs(after, limit),
        log: app.log
    });
}

/**
 * The outbox and what lives on it: the offline containers, this machine's uploads, and the
 * courier that delivers both. Answers with the uploads and the outbox, which the origin is given.
 */
function openOutbox(
    dir: string,
    key: Sealer,
    held: Session,
    openedStore: LocalStore,
    docs: LocalDocuments,
    opened: { projection: Projection; model: ContainerModel }
): { uploads: LocalUploads; queued: Outbox } {
    const outbox = new Outbox(join(dir, "outbox.sqlite"), key, app.log);
    copy.outbox = outbox;
    // What this machine changed with no server stays changed here until it is delivered, whatever
    // the server says about the container meanwhile (`store/pending-edits.ts`).
    const queued = outbox;
    opened.projection.layOver(() => queued.pendingEdits());
    copy.offlineContainers = new OfflineContainers(openedStore, docs, outbox, app.log, opened.projection, opened.model);
    // Files taken on this machine and delivered from it (ADR 0227). Their bytes are the one thing in
    // the copy that exists nowhere else until they are delivered, so the size limit keeps them.
    const uploads = new LocalUploads(openedStore, outbox, app.log);
    openedStore.keepWhile(() => uploads.keptPaths());
    const courier = new Courier({
        session: held,
        outbox,
        log: app.log,
        upstream: socketCaller(() => copy.gateway),
        // The only place an access token ever appears in this process is the socket's hello, and
        // the gateway is what sees it. A courier with no token waits, which is the same thing it
        // does with no network.
        token: () => (networkAllowed() ? copy.gateway?.token : undefined),
        store: openedStore,
        onChange: () => app.host.broadcast("note:outbox-changed"),
        delivered: (item, answer) => {
            if (item.method === "PUT") {
                uploads.delivered(item.path, answer);
            } else if (
                item.method === "PATCH" &&
                answer !== undefined &&
                match("PATCH", item.path.split("?", 1)[0]!) === "blobUpdate"
            ) {
                // A file's flag changed with no server (`safetyOffline`, origin/blob-safety.ts): the platform's
                // row, now that it has one, into every listing that names those bytes.
                copy.projection?.absorb("application/json", Buffer.from(JSON.stringify(answer)), item.path);
            }
        }
    });
    copy.courier = courier;
    const delivering = courier;
    uploads.connect(() => delivering.drain());
    courier.start();
    // Something may have been waiting since the last time this machine was on. Tried once at
    // startup rather than only on the sweep, so opening the app is enough to send it.
    setTimeout(() => void copy.courier?.drain(), 2_000).unref?.();
    return { uploads, queued };
}

/**
 * Closes the open copy, in the order the parts depend on one another, and detaches it from the
 * origin. Nothing on disk is touched. Answers with the database's last checkpoint, which is the one
 * step that cannot finish synchronously; `will-quit` holds the quit for it.
 */
export function closeCopy(): Promise<void> | undefined {
    // The denominator belongs to the account whose copy this was.
    copy.pushTotal = undefined;
    copy.resumeBackground = undefined;
    app.origin?.detachCopy();
    clearInterval(copy.backfilling);
    clearInterval(copy.copyingPlugins);
    copy.backfilling = undefined;
    copy.copyingPlugins = undefined;
    copy.backfill?.stop("The copy was closed.");
    // A sweep put off until its interval passes must not run against the next account's copy.
    copy.accessSweep?.stop();
    copy.permissionRefresh?.stop();
    copy.courier?.stop();
    copy.outbox?.close();
    // Anything typed in the last few seconds, before the copy goes. The debounce that keeps a
    // burst of keystrokes from being a burst of writes is exactly what would lose them here.
    copy.documents?.flush();
    copy.gateway?.close();
    copy.store?.close();
    const closing = copy.database?.close();
    copy.store = undefined;
    copy.documents = undefined;
    copy.database = undefined;
    copy.projection = undefined;
    copy.model = undefined;
    copy.search = undefined;
    copy.snapshots = undefined;
    copy.gateway = undefined;
    copy.outbox = undefined;
    copy.offlineContainers = undefined;
    copy.courier = undefined;
    copy.backfill = undefined;
    copy.pluginAssets = undefined;
    // The file copy runs on no timer of its own — the gateway closed above drove it — and the sweep's
    // one timer was stopped above; but the offline report reads the file copy's progress, and a closed
    // copy's count is not this account's.
    copy.blobCopy = undefined;
    copy.accessSweep = undefined;
    copy.permissionRefresh = undefined;
    copy.copyAccount = undefined;
    return closing;
}

/**
 * Which of a plugin's actions may be queued, from the registry the local copy is holding.
 *
 * Read out of the cached `/api/plugins/runtime` answer rather than from a list here, because it is
 * the plugin's declaration and this process must not have an opinion about it. No cached registry
 * means no deferring — which is right: a machine that has never reached the server has nothing to
 * send.
 *
 * The runtime view, and not the administrative `/api/plugins`, which is what this read until 1.0.0:
 * that route answers 403 to a member, so their copy never held it and nothing they did was ever
 * deferrable (ADR 0102). Both carry `deferrable`; only one of them is theirs to read.
 */
function deferrableActions(pluginId: string): string[] {
    const cached = copy.store?.get(url("pluginRuntime"));
    if (!cached) {
        return [];
    }
    try {
        const plugins = JSON.parse(cached.body.toString("utf8")) as { id: string; deferrable?: string[] }[];
        return plugins.find((plugin) => plugin.id === pluginId)?.deferrable ?? [];
    } catch {
        return [];
    }
}
