import {
    app,
    BrowserWindow,
    dialog,
    ipcMain,
    powerMonitor,
    safeStorage,
    session as sessions,
    shell,
    type Tray
} from "electron";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { systemClock } from "./clock.js";
import { createLogger } from "./logger.js";
import { trustSystemCertificates } from "./system-ca.js";
import { verifiedConnector } from "./tls/verify.js";
import { Agent, setGlobalDispatcher } from "undici";
import { buildDefaults } from "./build-defaults.js";
import type { SetupDefaults } from "./setup-page.js";
import { LocalOrigin, type RunningOrigin } from "./origin.js";
import { plaintextRefused, Session, sessionFile } from "./session.js";
import { nativeContract, ShellSource } from "./shell-source.js";
import { loadKey, type Sealer } from "./store/crypto.js";
import { LocalStore, type OfflinePolicy } from "./store/store.js";
import { byType, type LocalStorageReport } from "./store/usage.js";
import { Outbox } from "./store/outbox.js";
import { url } from "@note/protocol";
import { Backfill, type BackfillProgress } from "./store/backfill.js";
import { pushedPosition, pushSince, rememberPush } from "./store/watermarks.js";
import { PluginAssets } from "./store/plugin-assets.js";
import { OfflineContainers } from "./store/containers.js";
import { LocalDatabase } from "./store/database.js";
import { ContainerModel } from "./store/model.js";
import { PermissionRefresh } from "./store/permission-refresh.js";
import { AccessSweep } from "./store/access-sweep.js";
import { BlobCopy } from "./store/blob-copy.js";
import { Projection } from "./store/projection.js";
import { LocalSearch } from "./store/search.js";
import { Snapshots, UnreadableSnapshot } from "./store/snapshot.js";
import { restore, type RestoreProgress } from "./sync/restore.js";
import { Courier } from "./sync/courier.js";
import { LocalDocuments } from "./sync/documents.js";
import { SyncGateway } from "./sync/gateway.js";
import { Updater } from "./updater.js";
import { appUserModelId, NativeNotifications, type NativeNotificationRequest } from "./notifications.js";
import { Downloads, extensionOf, type DownloadCommand } from "./downloads.js";
import { forgetContainer as forgetOne } from "./store/forget.js";
import { createWindow, preloadPath } from "./window.js";
import { createTray, trayIconPath } from "./tray.js";
import type { WindowBounds } from "./session.js";
import { tunnelBinary } from "./vpn/binary.js";
import { VpnRoute } from "./vpn/tunnel.js";
import type { VpnMode, VpnSettings } from "./vpn/settings.js";

/**
 * The desktop app (ADR 0002, ADR 0039).
 *
 * The order matters and is the whole of this file:
 *
 * 1. A session store, which knows which server this installation talks to and holds the credential
 *    that proves who we are — in the operating system's keyring, never in the page.
 * 2. A shell source, which asks that server what shell it is serving and falls back to the one in the
 *    installer.
 * 3. A loopback origin, which serves that shell and proxies `/api` to the server.
 * 4. A window pointed at the origin.
 *
 * With no server configured, step 4 opens the setup page instead, and the rest of the app is already
 * running behind it — so answering the question is a reload rather than a restart.
 */

/**
 * The height of the strip the window controls are drawn in.
 *
 * It is the shell's tab-strip height (`h-10`, 40px) and has to be: the buttons sit *in* that strip,
 * beside the tabs, and a taller overlay would take a bite out of the pane below it while a shorter
 * one would clip them.
 */
const titleBarHeight = 40;

const development = !app.isPackaged;
const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
    // Two copies would be two local origins, two peers of the same documents and two of every
    // background job. The second one hands its window to the first and leaves.
    app.quit();
}

const log = createLogger({
    level: development ? "debug" : "info",
    file: join(app.getPath("userData"), "logs", "desktop.log"),
    console: development
});

// Before anything dials the server: a CA installed on this machine is one the browser already trusts,
// and without this the main process alone refuses it.
try {
    log.info({ added: trustSystemCertificates() }, "trusting the system's certificate authorities");
} catch (error) {
    log.warn({ err: error }, "could not read the system's certificate store; only the bundled CAs are trusted");
}
// And a chain BoringSSL cannot finish checking — an IP-constrained instance CA — is finished there
// (tls/verify.ts). The tunnel swaps this dispatcher for its own, which judges the same way.
setGlobalDispatcher(new Agent({ connect: verifiedConnector() }));

let origin: LocalOrigin | undefined;
let running: RunningOrigin | undefined;
let session: Session | undefined;
let shellSource: ShellSource | undefined;
/**
 * Every application window, in the order they were opened.
 *
 * There can be several (Ctrl+M), and each is its own renderer with its own socket and its own shell —
 * so anything this process has to say about the app as a whole is said to all of them.
 */
const windows = new Set<BrowserWindow>();
/** The window that last had focus, which is what "the window" means to a toast or a second launch. */
let focused: BrowserWindow | undefined;
/**
 * Whether the app is on its way out, as opposed to a window merely being closed.
 *
 * Closing the last window hides it rather than destroying it, so the app keeps hearing the server in
 * the background. That must never stand in front of a real quit — the tray's, the updater's, the
 * operating system's at logout, or Playwright's `app.close()` — which would otherwise be a quit that
 * silently leaves a hidden window and a process behind it.
 */
let quitting = false;
/** The notification area's icon. Absent where the platform would not have one; see `tray.ts`. */
let tray: Tray | undefined;
let store: LocalStore | undefined;
let gateway: SyncGateway | undefined;
let updater: Updater | undefined;
let notifications: NativeNotifications | undefined;
let downloads: Downloads | undefined;
let documents: LocalDocuments | undefined;
let outbox: Outbox | undefined;
let search: LocalSearch | undefined;
let database: LocalDatabase | undefined;
let projection: Projection | undefined;
let model: ContainerModel | undefined;
let blobCopy: BlobCopy | undefined;
/**
 * The denominator the **push** learned, kept because the walk may never learn one of its own.
 *
 * Both paths fill the same copy and a person watching a bar should not be able to tell which is
 * running, so whichever hears the number first reports it. The walk's own is preferred when it has
 * one — it comes from the same place — and this is what covers a copy the push filled.
 *
 * Cleared with the copy it describes: it is a fact about one account's set of readable containers.
 */
let pushTotal: number | undefined;

/** {@link forgetOne}, against this process's copy. See `store/forget.ts` for what it drops and why. */
function forgetContainer(containerId: string): void {
    forgetOne(containerId, store, projection, documents);
}

let snapshots: Snapshots | undefined;
let offlineContainers: OfflineContainers | undefined;
let backfill: Backfill | undefined;
/** The reconnect's access sweep (ADR 0195). Built with the copy, and asked at every welcome. */
let accessSweep: AccessSweep | undefined;
let backfilling: ReturnType<typeof setInterval> | undefined;
let pluginAssets: PluginAssets | undefined;
let copyingPlugins: ReturnType<typeof setInterval> | undefined;
let courier: Courier | undefined;
let vpn: VpnRoute | undefined;
let enforcing: ReturnType<typeof setInterval> | undefined;
/** The store's key, when the operating system will hold one. Absent means no local copy, ever. */
let sealer: Sealer | undefined;
/** Whose copy is open (ADR 0112). Undefined while nobody is signed in, or there is no keyring. */
let copyAccount: { id: string; email: string } | undefined;
/** What a restore that is running has done so far, so the settings panel can draw a bar (ADR 0120). */
let restoring: RestoreProgress | undefined;
/** Set by the first `will-quit`, so the teardown below runs once rather than once per pass. */
let shuttingDown = false;
/** Whether a window asked for during that teardown has already arranged a fresh start. */
let relaunching = false;
/**
 * Whether an installer is waiting for this process to go (ADR 0104).
 *
 * It changes one decision, and the reasoning is worth keeping: the quit is normally held while the
 * copy is closed in order — the outbox, the documents this peer has not sent, the database — and the
 * database is a **cache** that can be rebuilt from the copy on the next launch. A running installer
 * cannot wait, and an application that lingers in front of one is how a half-replaced installation
 * happens. So when these two want different things, the installer wins.
 */
let installing = false;

/**
 * Milliseconds since this process started, for the launch's own log lines.
 *
 * "Starting takes more than fifteen seconds" has half a dozen candidates on this path — the keyring,
 * opening the copy, the VPN's decision, the window's first paint, the socket's welcome — and a log
 * with wall-clock timestamps alone makes whoever reads it do the subtraction per line. So the lines
 * that bracket each step carry the number.
 */
function sinceLaunch(): number {
    return Math.round(process.uptime() * 1000);
}

async function start(): Promise<void> {
    log.info({ sinceLaunchMs: sinceLaunch() }, "the app is ready; starting");
    session = new Session(sessionFile(app.getPath("userData")), safeStorage, log);
    const refusedServer = session.refusedServerUrl();
    if (refusedServer) {
        // Nothing below will load a shell from it, ask it for an update or dial it: `serverUrl()`
        // answers undefined while it is saved, so the app starts as one with no server and the window
        // opens on the first-run page with the reason on it (audit L14).
        log.warn({ server: refusedServer }, "the saved server is plain http; not connecting to it");
    }

    // Before anything reaches for the network. Where the server is inside a university network this
    // is the only way to it, and `auto` will have decided within a few seconds whether it is needed
    // (ADR 0048).
    const tunnel = tunnelBinary(app.isPackaged, process.resourcesPath);
    if (!tunnel) {
        log.info("no VPN helper in this build; the server has to be reachable directly");
    }
    vpn = new VpnRoute({
        session,
        ...(tunnel && { binary: tunnel }),
        log,
        onChange: () => broadcast("note:vpn-changed")
    });

    shellSource = new ShellSource({
        // Packaged, the shell sits beside the compiled main process inside the asar; in development
        // it is the client's `dist`, which `npm run desktop:dev` has just built.
        bundled: app.isPackaged
            ? join(process.resourcesPath, "shell")
            : join(import.meta.dirname, "..", "..", "client", "dist"),
        cacheRoot: join(app.getPath("userData"), "shell-cache"),
        session,
        log
    });
    origin = new LocalOrigin({ session, shell: shellSource, log, route: vpn, setup: setupDefaults(session) });

    updater = new Updater({
        session,
        origin,
        log,
        onChange: (state) => broadcast("note:update-changed", state)
    });
    updater.start();

    /*
     * The identity the platform files a toast under. On Windows a notification belongs to an
     * AppUserModelID and is shown under the name and icon of the Start Menu shortcut carrying the
     * same one — so without this, an application whose toasts *work* shows them as coming from
     * `electron.app.Electron`, or does not show them at all. It has to agree with `appId` in
     * `electron-builder.yml`, which is what the installer writes onto the shortcut; a test asserts
     * that it does. A no-op everywhere else, which is why it is unconditional.
     */
    app.setAppUserModelId(appUserModelId);
    notifications = new NativeNotifications({
        log,
        reveal,
        // The shell's own id, back where the row is. What "open it" means belongs to the window: it
        // knows what the notification was about, and it is where every rule about *whether* a
        // container can be opened already lives. Only the window `reveal` just brought forward: every
        // window opening the same container at once is not what a click asked for.
        onActivate: (id) => primaryWindow()?.webContents.send("note:notification-activated", id)
    });

    /*
     * Downloads land in the Downloads folder without a dialog, and are listed in the shell (ADR 0194).
     * Every window shares the default session, so one listener covers all of them; the window that
     * started a download is the one whose list opens to show it.
     */
    downloads = new Downloads({
        log,
        file: join(app.getPath("userData"), "downloads.json"),
        folder: () => app.getPath("downloads"),
        openPath: (path) => shell.openPath(path),
        showInFolder: (path) => shell.showItemInFolder(path),
        trustFile: join(app.getPath("userData"), "download-trust.json"),
        confirmOpen: async (filename, risk) => {
            const parent = primaryWindow();
            const extension = extensionOf(filename);
            const options: Electron.MessageBoxOptions =
                risk === "program"
                    ? {
                          type: "warning",
                          buttons: ["Open", "Cancel"],
                          defaultId: 1,
                          cancelId: 1,
                          message: `“${filename}” can run on this computer.`,
                          detail: "Opening it may run a program. Only open it if you trust where it came from."
                      }
                    : {
                          type: "question",
                          buttons: ["Open", "Cancel"],
                          defaultId: 0,
                          cancelId: 1,
                          message: `Open “${filename}”?`,
                          detail: `Note does not know what a ${extension} file does when it is opened.`,
                          checkboxLabel: `Don’t ask again for ${extension} files`,
                          checkboxChecked: false
                      };
            const answer = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
            return { open: answer.response === 0, remember: answer.checkboxChecked };
        },
        onChanged: (entries) => broadcast("note:downloads-changed", entries)
    });
    const tracking = downloads;
    sessions.defaultSession.on("will-download", (_event, item, contents) => {
        const id = tracking.track(item);
        if (!contents.isDestroyed()) {
            contents.send("note:download-started", id);
        }
    });

    watchPower();

    // The local copy (ADR 0041). Absent when the operating system offers no keyring to hold its key:
    // the app then runs online-only, which is a refusal rather than a silent downgrade of the one
    // thing somebody asked for when they chose to keep a copy.
    sealer = loadKey(safeStorage, session.storeKey(), (value) => session!.rememberStoreKey(value));
    if (!sealer) {
        log.warn("no OS keyring; this machine keeps no local copy");
    }
    /*
     * And it belongs to an account (ADR 0112). It is opened for whoever the session says is signed
     * in — now, when a launch remembers somebody, or at the sign-in that first says who — and when a
     * different account signs in on this installation the open copy is closed and that account's is
     * opened instead. The closed one is not deleted: it is still its owner's copy, and a backup is
     * the second thing a copy is for (ADR 0045).
     */
    const remembered = session.user();
    if (sealer && remembered) {
        openCopy({ id: remembered.id, email: remembered.email });
    } else if (sealer) {
        log.info("nobody is signed in yet; the local copy opens at sign-in");
    }
    session.onUserChanged((user) => {
        if (!sealer || copyAccount?.id === user.id) {
            return;
        }
        if (copyAccount) {
            log.info({ from: copyAccount.email, to: user.email }, "another account signed in; swapping the local copy");
        }
        void closeCopy();
        openCopy({ id: user.id, email: user.email });
    });

    // Eviction is a sort over the whole table, so it runs on a timer rather than per write — a cache
    // that decides what to drop on every request spends more time deciding than fetching.
    enforcing = setInterval(() => {
        try {
            store?.enforce(session!.policy());
        } catch (error) {
            log.error({ err: error }, "could not enforce the offline policy");
        }
    }, 60_000);
    enforcing.unref?.();

    // The tunnel, if the settings ask for one. Awaited rather than left running, so that the shell
    // request below goes through it instead of failing and falling back to the bundled floor.
    await vpn.refresh();
    log.info({ sinceLaunchMs: sinceLaunch(), vpn: vpn.status().state }, "the route to the server is decided");

    running = await origin.start();
    log.info({ sinceLaunchMs: sinceLaunch() }, "the local origin is serving");

    registerHandlers();
    // Before the first window can be closed, because whether closing it hides or quits depends on it.
    tray = createTray(trayIconPath(app.isPackaged, process.resourcesPath), {
        log,
        onOpen: reveal,
        onNewWindow: () => newWindow(),
        onQuit: () => app.quit()
    });
    openWindow();

    /*
     * **The check runs behind the window** (ADR 0174).
     *
     * It was awaited up there, so that the first paint was the newest shell rather than the previous
     * one replaced a second later. What that costs against a server that is merely slow is up to four
     * seconds of nothing on screen before the app starts — and another four when the build has moved —
     * in front of an application whose whole claim is that it is holding everything already.
     *
     * So the window opens on what this machine has, and a shell that has really moved is a reload a
     * moment later. The common launch — the server serving the build the cache was filled from —
     * costs one request that nobody is waiting on and reloads nothing.
     */
    void shellSource
        .refresh()
        .then(({ changed }) => {
            if (changed) {
                reloadTheShell();
            }
        })
        .catch((error: unknown) => log.warn({ err: error }, "could not check the shell behind the window"));
}

/**
 * Puts every window that is showing the shell back on it, for a shell that changed under them.
 *
 * Only the shell: a window on the first-run page is asking a question the answer to which is what
 * would reload it, and `changeServer` has its own handling for those.
 */
function reloadTheShell(): void {
    if (!running) {
        return;
    }
    const shell = running.url;
    for (const window of windows) {
        if (!window.isDestroyed() && !onSetupPage(window)) {
            log.info("the server is serving a different shell; reloading the window onto it");
            void window.loadURL(shell);
        }
    }
}

/** Where one account's copy lives: its own directory, so that opening one never touches another. */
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
    const total = progress.total ?? pushTotal;
    return { ...progress, ...(total !== undefined && { total }), completedAt };
}

function copyDirectory(userData: string, accountId: string): string {
    return join(userData, "local", "accounts", accountId);
}

/**
 * A copy made before copies belonged to accounts (ADR 0112) sat directly in `local/`. It was that
 * account's all along — there was only ever one — so the first account to sign in after the change
 * takes it over, by moving the files rather than reading them back. Once, and only into a directory
 * that does not exist yet: a second account arriving later finds nothing to adopt and starts empty.
 */
function adoptLegacyCopy(userData: string, target: string): void {
    const local = join(userData, "local");
    if (existsSync(target) || !existsSync(local)) {
        return;
    }
    const entries = readdirSync(local).filter((entry) => entry !== "accounts");
    if (!entries.some((entry) => /^(store|outbox)\.sqlite|^index\.pglite/.test(entry))) {
        return;
    }
    mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const entry of entries) {
        try {
            renameSync(join(local, entry), join(target, entry));
        } catch (error) {
            log.warn({ err: error, entry }, "could not move part of the older local copy into the account's");
        }
    }
    log.info({ target, entries: entries.length }, "adopted the local copy made before copies were per account");
}

/**
 * Throws away every account's copy but the open one.
 *
 * Only on a change of server. A copy belongs to an account and holds one *instance's* rows, and
 * nothing in its directory name says which instance — so a copy made against the old server would be
 * opened as the new server's copy the next time that person signs in here. The open account's own
 * copy is not touched here: it is emptied in place, because it is open.
 */
function removeOtherCopies(userData: string): void {
    const accounts = join(userData, "local", "accounts");
    let entries: string[];
    try {
        entries = readdirSync(accounts);
    } catch {
        return;
    }
    for (const entry of entries) {
        if (entry === copyAccount?.id) {
            continue;
        }
        try {
            rmSync(join(accounts, entry), { recursive: true, force: true, maxRetries: 3 });
            log.info({ account: entry }, "removed another account's copy of the server this app has left");
        } catch (error) {
            log.warn({ err: error, account: entry }, "could not remove another account's copy");
        }
    }
}

/** How many accounts other than the open one keep a copy on this machine. They are kept, closed. */
function otherCopies(userData: string): number {
    try {
        return readdirSync(join(userData, "local", "accounts")).filter((entry) => entry !== copyAccount?.id).length;
    } catch {
        return 0;
    }
}

/**
 * Opens one account's copy and everything that lives on it (ADR 0041, 0042, 0043, 0046, 0061),
 * and attaches it to the origin. The mirror of {@link closeCopy}.
 */
function openCopy(account: { id: string; email: string }): void {
    const openingAt = Date.now();
    if (!sealer || !session || !origin) {
        return;
    }
    const userData = app.getPath("userData");
    const dir = copyDirectory(userData, account.id);
    adoptLegacyCopy(userData, dir);
    // This account's only, like the session file: the copy is sealed, but the directory names say which
    // accounts have used this machine. `local/` and `accounts/` are made here too when they are new.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    copyAccount = account;
    const held = session;
    const key = sealer;

    store = new LocalStore(join(dir, "store.sqlite"), key, log);

    // The peer in the middle (ADR 0042). It needs somewhere to keep documents, so it exists only
    // where the local copy does — an installation that keeps nothing forwards the socket instead, and
    // is exactly as offline-capable as a browser tab, which is what "nothing" means.
    documents = new LocalDocuments(store, log);
    /**
     * The local copy's database (ADR 0061), and the index that lives in it.
     *
     * Started here and **not awaited**. Reading a checkpoint back is about a quarter of a second
     * and a cold boot is a second and a bit; neither is time a window should spend not existing.
     * Nothing on the launch path searches, and every query inside waits for the open on its own.
     */
    // The copy's directory, not a file: the database is a Postgres datadir whose blocks are sealed
    // (ADR 0182), and it knows the two names inside it — the one it uses and the one it imports from.
    database = new LocalDatabase(dir, key, log);
    projection = new Projection(database, store, documents, log);
    model = new ContainerModel(database);
    search = new LocalSearch(database);
    // A document's text moving is a row that needs reading again. The listing half comes through
    // the proxy; this is the half the CRDT peer owns.
    documents.onChanged((containerId) => projection?.touched(containerId));
    void database
        .open()
        .then(async ({ loaded }) => {
            if (!loaded) {
                // Nothing came back from disk: a first launch, a discarded checkpoint, or a copy
                // that was filled before this database existed. The harvest is the only thing
                // that finds those, and it is a walk over the cache rather than a request.
                await projection?.rebuild();
            }
        })
        .catch((error: unknown) => {
            // An index that will not come up is a search that has to go to the server, which is
            // what happened before any of this existed. It is not a reason to refuse to start.
            log.error({ err: error }, "the local database could not be opened; searching needs the server");
        });
    snapshots = new Snapshots(store, documents, held, log, model);
    const openedStore = store;
    /*
     * A share changed above rows this copy holds (ADR 0158). The server re-sends the one container the
     * grant is on; this notices its level moved and reads again what is beneath it.
     */
    const permissionRefresh = new PermissionRefresh({
        held: (ids) => model!.permissions(ids),
        descendants: async (containerId) => (await projection?.descendants(containerId)) ?? [],
        fetch: async (path) => origin?.peek(path),
        apply: async (rows) => projection?.apply(rows),
        // What a batch answer leaves out is not readable any more (ADR 0146, 0195), and a row this
        // copy holds that is not readable any more is one it must not keep.
        forget: forgetContainer,
        log
    });
    /*
     * The files half of the read path (ADR 0140). It writes through the proxy's own `keep`, which is
     * what puts a listing in front of the projection and a body under the URL the shell asks at —
     * `origin` is attached below and exists by the time anything arrives, because nothing arrives
     * before a socket is welcomed.
     */
    blobCopy = new BlobCopy({
        wanted: () => held.policy().mode === "all",
        holds: (paths) => origin?.holdsAll(paths) ?? new Set<string>(),
        keep: (path, contentType, body) => origin?.keep(path, contentType, body),
        ask: (items) => gateway?.askForBlobs(items) ?? false,
        // From the listings already on disk, which is what lets a connection pick up a copy an
        // earlier one did not finish. `model` reads the projection's own table.
        listed: (after, limit) => model!.listedBlobs(after, limit),
        log
    });
    gateway = new SyncGateway({
        session: held,
        documents,
        log,
        route: vpn,
        // The window's socket ends in this process, so it is open whether or not there is a
        // server and the shell cannot tell the difference from where it stands. This is the only
        // way it ever finds out.
        onChange: (online) => {
            broadcast("note:server-changed", online);
            if (online) {
                /*
                 * A welcome is the one moment this machine knows it has been away, and a revoke or a
                 * move made while it was away is pushed to nobody (ADR 0195). Not awaited, and bounded
                 * inside — see `store/access-sweep.ts` for what it costs.
                 */
                void accessSweep?.connected().catch((error: unknown) => {
                    log.warn({ err: error }, "could not check what this account may still read");
                });
            }
        },
        // The live half of ADR 0124: a container deleted while this app is running leaves the copy
        // now, rather than at whatever full pass next happens to notice it is gone.
        onContainerGone: (containerId) => forgetContainer(containerId),
        /*
         * The container read path (ADR 0137): one frame out per connection, batches in.
         *
         * The push resumes from its **own** mark, floored by the walk's — see `store/watermarks.ts`
         * for why those are two questions rather than one. A machine that filled its copy over HTTP
         * and then reconnects continues from where that got to; one that holds nothing asks for
         * everything and is answered from the ACL-scoped scan.
         */
        containers: {
            since: () => pushSince(openedStore),
            apply: async (batch) => {
                if (typeof batch.total === "number") {
                    pushTotal = batch.total;
                }
                const live = batch.rows.filter((row) => !row.deletedAt);
                // Before the write, because afterwards the level it replaced is gone. See
                // `store/permission-refresh.ts`.
                const moved = await permissionRefresh.changed(live).catch(() => [] as string[]);
                await projection?.apply(live);
                if (moved.length > 0) {
                    void permissionRefresh.refresh(moved).catch((error: unknown) => {
                        log.warn({ err: error }, "could not read a shared subtree again");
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
                 * (ADR 0195). Not `removed`: they still exist, and something beneath one may still be
                 * readable through another grant — so the id is forgotten and what was held beneath it
                 * is asked about again, through the ACL. Ids this copy never held cost nothing.
                 *
                 * Not awaited: it is a request, and the batch in front of it must not wait on one.
                 */
                if (batch.unreadable && batch.unreadable.length > 0) {
                    void permissionRefresh.withdraw(batch.unreadable).catch((error: unknown) => {
                        log.warn({ err: error }, "could not apply what this account may no longer read");
                    });
                }
                for (const document of batch.documents) {
                    gateway?.adopt(document.containerId, document.kind);
                }
                /*
                 * **A live frame is somebody's change, and says nothing about where this copy stands**
                 * (ADR 0195). It is sent to every connected reader the moment a container changes,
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
                     * 0136). It is true because the set is closed: the copy holds every container
                     * this account can read, so it holds every child of every one of them.
                     *
                     * **The whole copy, not this frame's rows** — `complete` rides the last frame of
                     * the last page, so marking `batch.rows` marked the final few hundred and left
                     * every level before them refusing offline.
                     */
                    await projection?.markEveryLevelListed();
                }
            }
        },
        // What those containers hold, over the same socket (ADR 0140). Its presence is what asks
        // for the files at all — an installation with no copy passes nothing here and is sent
        // nothing, which is what a browser tab already is.
        blobs: blobCopy,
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
                void pluginAssets?.run();
            }
        }
    });
    outbox = new Outbox(join(dir, "outbox.sqlite"), key, log);
    offlineContainers = new OfflineContainers(store, documents, outbox, log, projection, model);
    courier = new Courier({
        session: held,
        outbox,
        log,
        // The only place an access token ever appears in this process is the socket's hello, and
        // the gateway is what sees it. A courier with no token waits, which is the same thing it
        // does with no network.
        token: () => gateway?.token,
        store,
        onChange: () => broadcast("note:outbox-changed")
    });
    courier.start();
    // Something may have been waiting since the last time this machine was on. Tried once at
    // startup rather than only on the sweep, so opening the app is enough to send it.
    setTimeout(() => void courier?.drain(), 2_000).unref?.();

    origin.attachCopy({
        store,
        gateway,
        search,
        projection,
        model,
        containers: offlineContainers,
        outbox: {
            queue: outbox,
            // Which actions may wait is the plugin's declaration, read from the registry the
            // shell has already fetched — which the local copy is holding, so this works with no
            // server, which is the only time it is asked.
            deferrable: (pluginId, action) => deferrableActions(pluginId).includes(action)
        }
    });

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
    /** Whether a pass has run to the end since this copy was opened. See `consider` below. */
    let walkedThisLaunch = false;
    const attachedTo = origin;
    backfill = new Backfill({
        warm: (path) => attachedTo.warm(path),
        // Not `warm` with a flag: see `LocalOrigin.peek` for the release that flag spent being dropped.
        peek: (path) => attachedTo.peek(path),
        held: (path) => attachedTo.held(path),
        keep: (path, contentType, body) => attachedTo.keep(path, contentType, body),
        store,
        documents,
        log,
        // What the change feed's removals drop. See `forgetContainer`.
        forget: forgetContainer,
        // And what a withdrawn share drops, which is the one disappearance no feed reports.
        levelsKnown: async (containerIds) => projection?.markManyListed(containerIds),
        descendants: async (containerId) => (await projection?.descendants(containerId)) ?? [containerId],
        // Only the ends of a pass: `report` fires on every request, and a line per request in
        // the log would be the copy's own noise drowning out everything it was copying past.
        onProgress: (progress) => {
            if (progress.state === "done") {
                walkedThisLaunch = true;
            }
            if (progress.state !== "running") {
                log.info({ ...progress }, "the local copy's pass ended");
            }
        }
    });
    /*
     * And what no frame can carry: a share withdrawn, or a container moved out of one, while this
     * machine was not connected (ADR 0195). In every mode that keeps rows, because every one of them
     * now keeps pushed rows — "Everything" is about bodies, not about who may read what.
     */
    accessSweep = new AccessSweep({
        wanted: () => held.policy().mode !== "nothing",
        shares: async () => backfill?.reconcileSharesNow(),
        held: async () => (copyAccount ? ((await model?.notOwnedBy(copyAccount.id)) ?? []) : []),
        verify: async (ids) => (await permissionRefresh.verify(ids)) ?? false,
        log
    });
    const consider = (): void => {
        if (held.policy().mode !== "all") {
            return;
        }
        const last = backfill?.completedAt();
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
        backfill?.start();
    };
    // Every minute rather than every ten. A pass that stood down — no signed-in window yet, at
    // launch — writes no watermark, so this tick is what picks it back up; ten minutes of a
    // settings panel saying it is waiting, when the window signed in nine minutes ago, is its
    // own bug report. The tick costs nothing while a pass runs or one finished recently.
    setTimeout(consider, 20_000).unref?.();
    backfilling = setInterval(consider, 60_000);
    backfilling.unref?.();

    /*
     * The plugins' own code (ADR 0105).
     *
     * On **every** setting that keeps anything, not only "Everything": the walk above copies
     * content, and this copies the machinery that draws it. A document copied without the
     * document plugin's chunks is a container that cannot be opened, which is the same as not
     * having copied it.
     *
     * Its own timer, and a slow one. A pass that finds the registry where it left it asks nothing
     * of anything (ADR 0131), and one that finds it moved asks for fifteen fingerprints — so the
     * cost of asking often is nearly zero, and the answer only changes when a plugin is installed
     * or upgraded, so there is no reason to ask often either. Five minutes picks up an upgrade
     * while somebody is still at the machine.
     */
    pluginAssets = new PluginAssets({
        warm: (path) => attachedTo.warm(path),
        holds: (path) => attachedTo.holds(path),
        // What the prune reads and writes. The store is the only thing that knows which files of a
        // bundle are still here after five upgrades; the platform is the only thing that knows which
        // of them are still wanted.
        stored: (prefix) => openedStore.pathsUnder(prefix),
        forget: (path) => openedStore.forget(path),
        // The socket is told when the plugins change, so nothing here has to go and look.
        version: () => gateway?.registryVersion,
        // Development checks every file; a shipped app trusts the fingerprints. `isPackaged` is the
        // honest test for "this is a checkout": `npm run desktop:dev` runs through the Electron CLI
        // and rebuilds its plugins all day, and NOTE_PLUGIN_VERIFY is the same lever for an installed
        // app whose copy is suspected of having lost something.
        verify: () => !app.isPackaged || process.env.NOTE_PLUGIN_VERIFY === "1",
        watermark: {
            read: () => openedStore.meta(pluginAssetsKey),
            write: (value) => openedStore.setMeta(pluginAssetsKey, value)
        },
        log
    });
    const copyPlugins = (): void => {
        if (held.policy().mode === "nothing") {
            return;
        }
        void pluginAssets?.run();
    };
    setTimeout(copyPlugins, 25_000).unref?.();
    copyingPlugins = setInterval(copyPlugins, 5 * 60_000);
    copyingPlugins.unref?.();
    log.info(
        { account: account.email, dir, ms: Date.now() - openingAt, sinceLaunchMs: sinceLaunch() },
        "opened the local copy"
    );
}

/**
 * Closes the open copy, in the order the parts depend on one another, and detaches it from the
 * origin. Nothing on disk is touched. Answers with the database's last checkpoint, which is the one
 * step that cannot finish synchronously; `will-quit` holds the quit for it.
 */
function closeCopy(): Promise<void> | undefined {
    // The denominator belongs to the account whose copy this was.
    pushTotal = undefined;
    origin?.detachCopy();
    clearInterval(backfilling);
    clearInterval(copyingPlugins);
    backfilling = undefined;
    copyingPlugins = undefined;
    backfill?.stop("The copy was closed.");
    courier?.stop();
    outbox?.close();
    // Anything typed in the last few seconds, before the copy goes. The debounce that keeps a
    // burst of keystrokes from being a burst of writes is exactly what would lose them here.
    documents?.flush();
    gateway?.close();
    store?.close();
    const closing = database?.close();
    store = undefined;
    documents = undefined;
    database = undefined;
    projection = undefined;
    model = undefined;
    search = undefined;
    snapshots = undefined;
    gateway = undefined;
    outbox = undefined;
    offlineContainers = undefined;
    courier = undefined;
    backfill = undefined;
    pluginAssets = undefined;
    copyAccount = undefined;
    return closing;
}

/** How far a new window sits from the one it was opened from, so it is visibly a second window. */
const cascadeOffset = 32;

/**
 * Opens an application window.
 *
 * The first one goes back where the app was left. One opened *from* another window cascades from
 * that window instead, and is never born maximised because the saved state was: two maximised windows
 * stacked exactly on top of each other look like one window and a shortcut that did nothing. Both
 * write their place down as they move, so the last one moved is where the next launch opens.
 */
function openWindow(from?: BrowserWindow): BrowserWindow | undefined {
    if (comeBackAfterQuit() || !running || !session) {
        return undefined;
    }
    // Captured, because the callback below outlives this narrowing: `session` is a module-level
    // `let` that a sign-out can clear, and a closure over it is not narrowed by the guard above.
    const held = session;
    // With no server configured there is nothing to load a shell from, so the first-run page is what
    // the window opens on. Either way the navigation carries the launch secret, which is what earns
    // the page the cookie its subresources are let through with.
    const url = new URL(running.url);
    if (!session.serverUrl()) {
        url.pathname = "/__setup";
    }
    // Where it was last, and where to write the next one. Part of the same report as the workspaces:
    // the app did not remember anything about how it had been left.
    const bounds: WindowBounds | undefined = from && !from.isDestroyed() ? cascade(from) : held.windowBounds();
    const window = createWindow({
        url: url.toString(),
        secret: running.secret,
        titleBarHeight,
        preload: preloadPath(),
        development,
        ...(bounds && { bounds }),
        onBounds: (next) => held.rememberWindowBounds(next),
        onNewWindow: (source) => newWindow(source)
    });
    windows.add(window);
    if (windows.size === 1) {
        window.once("ready-to-show", () => log.info({ sinceLaunchMs: sinceLaunch() }, "the window has painted"));
    }
    focused = window;

    window.on("focus", () => {
        focused = window;
    });
    window.on("close", (event) => closeOrHide(window, event));
    /*
     * A hidden window is the app running in the background, and its socket is what hears the server.
     * Chromium throttles the timers of a page nobody can see — down to once a minute after a while —
     * which is a heartbeat that misses its deadline and a reconnection that waits a minute to try.
     * So a hidden window is not throttled, and a visible one goes back to the ordinary rules.
     */
    window.on("hide", () => {
        if (!window.isDestroyed()) {
            window.webContents.setBackgroundThrottling(false);
        }
    });
    window.on("show", () => {
        if (!window.isDestroyed()) {
            window.webContents.setBackgroundThrottling(true);
        }
    });
    window.on("closed", () => {
        windows.delete(window);
        if (focused === window) {
            focused = undefined;
        }
        if (windows.size === 0) {
            // Toasts outlive the window that asked for them, and a click on one of those would raise a
            // window that no longer exists and address a shell that is not running. Only the last
            // window: while any is left, even a hidden one, a click still has somewhere to go.
            notifications?.dismissAll();
        }
    });
    return window;
}

/**
 * Asked for a window while quitting: once the teardown has begun there is no origin to load it from
 * and no copy behind it, so a window opened now is a blank page on a process about to exit. Whoever
 * asked — a second launch, the tray, a toast — gets the app back instead, started fresh once this
 * one is gone.
 */
function comeBackAfterQuit(): boolean {
    if (!shuttingDown) {
        return false;
    }
    if (!relaunching) {
        relaunching = true;
        log.info("asked for a window while quitting; starting again once this one has exited");
        app.relaunch();
    }
    return true;
}

/** A place beside `from`, at its size, and not maximised. See {@link openWindow}. */
function cascade(from: BrowserWindow): WindowBounds {
    const { x, y, width, height } = from.getNormalBounds();
    return { x: x + cascadeOffset, y: y + cascadeOffset, width, height };
}

/**
 * "New window", from the shortcut or the tray.
 *
 * From the tray with nothing on screen, the hidden window **is** the new window: it is shown rather
 * than joined by a second one, because a second hidden renderer would be a second socket forwarding
 * every notification for no one to see.
 */
function newWindow(from?: BrowserWindow): void {
    const visible = [...windows].filter((window) => !window.isDestroyed() && window.isVisible());
    if (visible.length === 0 && windows.size > 0) {
        reveal();
        return;
    }
    openWindow(from ?? primaryWindow())?.focus();
}

/**
 * Closing a window: destroyed normally, hidden when it is the one keeping the app alive.
 *
 * The last window is the renderer whose socket delivers notifications (ADR 0053), so destroying it
 * would make "running in the background" a process that hears nothing. Hidden, it keeps its socket,
 * its shell and its place, and the tray, a second launch or a toast brings it back as it was.
 *
 * Not when the app is quitting — see {@link quitting} — and not when there is no tray: an app with no
 * window and no icon is a process nobody can find, which is the concern `window-all-closed` states.
 */
function closeOrHide(window: BrowserWindow, event: Electron.Event): void {
    if (quitting || !tray) {
        return;
    }
    const others = [...windows].some((other) => other !== window && !other.isDestroyed());
    if (others) {
        return;
    }
    event.preventDefault();
    // Out of full screen first: on macOS hiding a full-screen window leaves an empty black Space behind.
    if (window.isFullScreen()) {
        window.setFullScreen(false);
    }
    window.hide();
}

/** The window a toast, a second launch or a dialog means: the last one focused, else any. */
function primaryWindow(): BrowserWindow | undefined {
    if (focused && !focused.isDestroyed() && windows.has(focused)) {
        return focused;
    }
    const live = [...windows].filter((window) => !window.isDestroyed());
    return live.find((window) => window.isVisible()) ?? live[0];
}

/** Says something about the app as a whole to every window, each of which is its own shell. */
function broadcast(channel: string, ...args: unknown[]): void {
    for (const window of windows) {
        if (!window.isDestroyed()) {
            window.webContents.send(channel, ...args);
        }
    }
}

/**
 * Brings the window to the front, from a place that is not a click in the window.
 *
 * The callers are the operating system's: a second launch of an application that is already running,
 * a click on one of its notifications, and the tray. All mean "show me the thing", and a window that
 * is minimised, hidden in the background, behind another application or on another workspace has to
 * be dealt with in three steps rather than one — `focus` alone does nothing to a minimised window on
 * any platform. With no window at all there is nothing to bring forward, so one is opened.
 */
function reveal(): void {
    if (comeBackAfterQuit()) {
        return;
    }
    const window = primaryWindow();
    if (!window) {
        openWindow();
        return;
    }
    if (window.isMinimized()) {
        window.restore();
    }
    window.show();
    window.focus();
    focused = window;
}

/**
 * Takes VPN settings from a page and stores them.
 *
 * Everything is optional and anything missing keeps its current value, so the settings pane can send
 * one field. The password is the exception in both directions: `""` leaves it alone, `null` forgets
 * it, and it is never sent back.
 */
function saveVpn(input: Record<string, unknown>): { ok: boolean; message?: string } {
    if (!session) {
        return { ok: false, message: "The app is still starting." };
    }
    const current = session.vpn();
    const mode = input.mode;
    const settings: VpnSettings = {
        mode: mode === "off" || mode === "auto" || mode === "always" ? (mode as VpnMode) : current.mode,
        gateway: typeof input.gateway === "string" && input.gateway.trim() ? input.gateway.trim() : current.gateway,
        group: typeof input.group === "string" ? input.group.trim() : current.group,
        username: typeof input.username === "string" ? input.username.trim() : current.username
    };
    const password = input.password === null ? null : typeof input.password === "string" ? input.password : undefined;
    // A gateway is not a setting like the others: it is the machine the password is handed to. Moving
    // it without a new password to go with it would spend the one on file on a server it was never
    // typed for, so the password does not follow the gateway — it is forgotten and asked for again.
    // The page cannot read the password (`status()` only ever says whether one is held), but until
    // this line it could choose where the tunnel offered it (security audit 2026-09-07, M6).
    const moving = settings.gateway !== current.gateway;
    const carried = moving && (password === undefined || password === "") ? null : password;
    return session.setVpn(settings, carried);
}

/**
 * What the first-run page knows: the build's defaults, and — while the saved server is one this app
 * refuses — why the page is showing at all, with the same address over https already in the field.
 *
 * A plaintext address saved before `note:configure` refused them is never loaded, updated from or
 * dialled (`Session.serverUrl`). Somebody who was using the app yesterday is owed a sentence saying so
 * rather than a first-run page that looks as though their settings were lost.
 */
function setupDefaults(held: Session): () => SetupDefaults {
    return () => {
        const built = buildDefaults();
        const refused = held.refusedServerUrl();
        if (!refused) {
            return built;
        }
        let secure: string | undefined;
        try {
            const url = new URL(refused);
            url.protocol = "https:";
            secure = url.origin;
        } catch {
            secure = undefined;
        }
        return {
            ...built,
            ...(secure && { url: secure }),
            notice:
                `This app was connected to ${refused} over plain http, which anyone on the network could ` +
                `rewrite, and it loads its interface, plugins and updates from that server. Enter an https ` +
                `address to continue.`
        };
    };
}

/** Whether a window is showing the first-run page rather than the shell. */
function onSetupPage(window: BrowserWindow): boolean {
    try {
        return new URL(window.webContents.getURL()).pathname === "/__setup";
    } catch {
        return false;
    }
}

/**
 * Asks about a server change in a window the page cannot draw.
 *
 * `configure` is on the bridge, and the bridge is reachable from the page — which is where plugin
 * code runs (D4) and where any injection would land. Everything this app executes comes from the
 * server it is pointed at: the shell, every plugin bundle, and through the updater's feed the next
 * installer. So the one thing a page must not be able to do quietly is move it (audit H1).
 *
 * Cancel is the default button and the escape route, because the safe answer to a question nobody
 * asked is no.
 */
async function confirmServerChange(from: string, to: string, parent: BrowserWindow | undefined): Promise<boolean> {
    const options = {
        type: "warning" as const,
        buttons: ["Cancel", "Connect"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: "Connect to a different server?",
        message: `Connect this app to ${to}?`,
        detail:
            `It is connected to ${from}. This app loads its interface, its plugins and its own updates ` +
            `from whichever server it is connected to, so a server you did not choose can replace the app ` +
            `itself. Connecting deletes everything this machine keeps of ${from}: the copy of your work, ` +
            `anything still waiting to be sent to it, and the copies kept here for any other accounts.`
    };
    // On the window that asked, so the question sits on the page it is about rather than another one.
    const window = parent && !parent.isDestroyed() ? parent : primaryWindow();
    const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
    return response === 1;
}

function registerHandlers(): void {
    // Synchronous, and the only handler that is: the preload reads it while the window loads, so the
    // shell can format its very first date in this machine's clock (`clock.ts`).
    ipcMain.on("note:clock", (event) => {
        event.returnValue = systemClock();
    });

    ipcMain.handle("note:configure", async (event, value: unknown) => {
        const asking = BrowserWindow.fromWebContents(event.sender) ?? undefined;
        // Two shapes, because the first-run page grew a second half: a bare address, or an address
        // together with the VPN that is the only way to reach it (ADR 0048).
        const request =
            typeof value === "string"
                ? { url: value }
                : ((value ?? {}) as { url?: unknown; vpn?: Record<string, unknown> });
        const address = typeof request.url === "string" ? request.url.trim() : "";
        if (address === "") {
            return { ok: false, message: "Enter the address of your Note server." };
        }
        let url: URL;
        try {
            url = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`);
        } catch {
            return { ok: false, message: "That does not look like a web address." };
        }

        // Plaintext is refused unless the server is on this machine. An address anything on the path
        // can rewrite is an address that can replace the application, because the shell, the plugins
        // and the installer all come from it — and the update is downloaded and installed without
        // anybody watching (ADR 0104). The development instance is `http://localhost:4242`, which is
        // why loopback stays allowed and why this is not simply "https only".
        if (plaintextRefused(url)) {
            return { ok: false, message: "A Note server has to be reached over https." };
        }

        // Moving an app that already has a server is asked about first, and asked outside the page.
        // The shell never calls `configure`; the first-run page does, and only ever when there is no
        // server to change. So a request to move an app that has one did not come from the person
        // using it, and the dialog is what tells them so.
        const configured = session?.serverUrl();
        if (configured && configured !== url.origin) {
            if (!(await confirmServerChange(configured, url.origin, asking))) {
                log.warn({ from: configured, to: url.origin }, "a server change was refused at the dialog");
                return { ok: false, message: "The app is still connected to its original server." };
            }
        }

        if (request.vpn) {
            const saved = saveVpn(request.vpn);
            if (!saved.ok) {
                return saved;
            }
        }

        // Asked before it is stored: a typo saved is a typo the next launch inherits, and "is there a
        // Note server here" is one request. The health probe is unauthenticated by design — it is
        // what the container orchestrator reads — so this works before anybody has signed in.
        const reach = async (): Promise<{ ok: boolean; message?: string }> => {
            try {
                const response = await fetch(new URL("/api/health", url), { signal: AbortSignal.timeout(8000) });
                if (!response.ok) {
                    return {
                        ok: false,
                        message: `The server answered ${response.status}. Is that the right address?`
                    };
                }
                return { ok: true };
            } catch (error) {
                log.warn({ err: error, url: url.origin }, "could not reach the configured server");
                return { ok: false, message: "Could not reach a Note server at that address." };
            }
        };

        let reached = await reach();
        if (!reached.ok && session?.vpn().mode !== "off" && session?.vpnPassword()) {
            // The server is very probably inside the university, which is what the VPN is for. This
            // is the one moment the tunnel has to be opened for an address that is not saved yet.
            await vpn?.up(url, true);
            const status = vpn?.status();
            if (status?.state !== "up") {
                return {
                    ok: false,
                    message: status?.reason ?? "Could not connect to the VPN."
                };
            }
            reached = await reach();
        }
        if (!reached.ok) {
            return reached;
        }

        const changing = session?.serverUrl() !== url.origin;
        session?.setServerUrl(url.origin);
        if (changing) {
            // Another instance's data is not this one's, and the shell caches are keyed by server
            // anyway. Dropping it here is what stops a switch leaving rows nothing can ever answer.
            store?.clear();
            // And the projection of it. A row that outlives the responses it was harvested from is a
            // search hit pointing at another instance's container.
            void database?.clear();
            // Including the generation a database that would not open left beside the live one
            // (ADR 0189), which is the previous instance's rows kept against a bug of ours.
            database?.forgetSetAside();
            /*
             * **And the queue**, which is the one piece of the old copy that does something by itself.
             * The courier posts whatever is waiting to whichever server is configured when it drains,
             * so a message written offline for one instance would be sent to the next one's plugin RPC
             * under whatever account answers there (audit L16).
             */
            outbox?.clear();
            // The other accounts' copies, for the same reason and one worse: the copy is keyed by
            // account, not by server, so the next time one of those people signs in here their old
            // instance's rows would be opened as this instance's copy.
            removeOtherCopies(app.getPath("userData"));
        }
        // The server may have moved to or from somewhere the VPN is needed for, and the tunnel's
        // list of what it may dial is built from the address that was just saved.
        await vpn?.refresh();
        await shellSource?.refresh();
        // The window is showing the setup page; the shell is a navigation away, on the same origin. So
        // is every other window still on it — one opened before the question was answered is asking
        // a question that no longer exists.
        if (running) {
            const shell = running.url;
            await Promise.all(
                [...windows]
                    .filter((window) => !window.isDestroyed())
                    .filter((window) => window === asking || onSetupPage(window))
                    .map((window) => window.loadURL(shell))
            );
        }
        return { ok: true };
    });

    /**
     * The VPN (ADR 0048).
     *
     * Called with nothing it reports the settings and what the tunnel is doing; called with settings
     * it saves them and applies them at once. The password only ever goes in: `status()` reports
     * whether one is held, never what it is, because the page it would be reported to is the page
     * plugin code runs in.
     */
    ipcMain.handle("note:vpn", async (_event, value: unknown) => {
        if (value && typeof value === "object") {
            const saved = saveVpn(value as Record<string, unknown>);
            if (!saved.ok) {
                return { ...vpn?.status(), error: saved.message };
            }
            await vpn?.reconsider();
        }
        return vpn?.status();
    });

    /**
     * Writing the copy out, reading it back, and pushing it into a fresh installation (ADR 0045).
     *
     * All three ask the operating system for a directory rather than taking a path from the page: a
     * renderer that could name a filesystem path is a renderer that can write anywhere this process
     * can, and the shell has no business knowing where anything is.
     */
    ipcMain.handle("note:survival", async (_event, command: unknown) => {
        if (!snapshots || !store) {
            return { ok: false, message: "This machine keeps no copy to work with." };
        }
        const request = (command ?? {}) as { action?: string; rootId?: string };

        if (request.action === "check") {
            return { ok: true, check: await snapshots.check() };
        }

        if (request.action === "snapshot") {
            const chosen = await dialog.showOpenDialog({
                title: "Where should the snapshot go?",
                properties: ["openDirectory", "createDirectory"],
                buttonLabel: "Write it here"
            });
            if (chosen.canceled || !chosen.filePaths[0]) {
                return { ok: true, cancelled: true };
            }
            const stamp = new Date().toISOString().replace(/[:.]/g, "-");
            return { ok: true, snapshot: await snapshots.write(join(chosen.filePaths[0], `note-snapshot-${stamp}`)) };
        }

        if (request.action === "restore") {
            const chosen = await dialog.showOpenDialog({
                title: "Which snapshot should be restored?",
                properties: ["openDirectory"],
                buttonLabel: "Restore this"
            });
            if (chosen.canceled || !chosen.filePaths[0]) {
                return { ok: true, cancelled: true };
            }
            const token = gateway?.token;
            const server = session?.serverUrl();
            if (!token || !server || !request.rootId) {
                // The shell knows which root it is signed into; this process does not, and guessing
                // would put somebody's whole instance in the wrong place.
                return { ok: false, message: "Sign in to the server you are restoring into first." };
            }
            /*
             * A folder that is not a snapshot is refused, in a sentence.
             *
             * "Restore this" on the wrong directory is a likely mistake — the parent of the one that
             * was meant, most often — and reading one is three files that must all be there. Left to
             * throw, the renderer's own catch reported it as "The desktop app did not answer", which
             * names neither what happened nor what to do about it.
             */
            let read: ReturnType<typeof Snapshots.read>;
            try {
                read = Snapshots.read(chosen.filePaths[0]);
            } catch (error) {
                log.warn({ err: error, directory: chosen.filePaths[0] }, "that folder could not be read");
                return {
                    ok: false,
                    // A snapshot this app is too old to read already says so in words; anything else
                    // is a folder that is not one, and the useful answer is which folder to pick.
                    message:
                        error instanceof UnreadableSnapshot
                            ? error.message
                            : "That folder is not a snapshot. Choose the one a snapshot was written into."
                };
            }
            /*
             * The documents, into this machine's peer, **before** anything is pushed (ADR 0120).
             *
             * `onRestored` below hands each container to the peer and the peer sends what the server
             * is missing — so what is not in the peer is not restored. On the machine that wrote the
             * snapshot everything already is; on a machine that has only the directory — a
             * reinstall, a new laptop, an external drive, which is the case this whole feature is
             * for — this is the only thing that puts it there. Without it a restore reported every
             * container created and every document lost, and said nothing about it.
             */
            const absorbed = snapshots.absorb(chosen.filePaths[0]);
            restoring = { created: 0, skipped: 0, files: 0, inherited: 0, failed: [], total: read.containers.length };
            const progress = await restore({
                serverUrl: server,
                token,
                containers: read.containers,
                blobs: read.blobs,
                account: read.account,
                rootId: request.rootId,
                log,
                // Every container that now exists gets its document pushed by the ordinary peer
                // machinery: subscribe, be told what the server has, send the difference (ADR 0042).
                onRestored: (containerId) => gateway?.adopt(containerId),
                // Read back off the `note:offline` answer the settings panel already polls, so a push
                // that takes an hour is visibly a thing that is happening. A bridge method would have
                // cost a raised `nativeContract`, which is a new installer for everybody.
                onProgress: (current) => {
                    restoring = { ...current };
                }
            });
            restoring = undefined;
            return {
                ok: true,
                restore: {
                    ...progress,
                    documents: absorbed.documents,
                    damaged: [...read.damaged, ...absorbed.unreadable]
                }
            };
        }

        return { ok: false, message: "Unknown request." };
    });

    ipcMain.handle("note:outbox", async (_event, command: unknown) => {
        if (!outbox) {
            return { ok: false, message: "This machine keeps nothing to send later." };
        }
        const request = (command ?? {}) as { action?: string; id?: string };
        if (request.action === "discard" && request.id) {
            outbox.remove(request.id);
        } else if (request.action === "retry" && request.id) {
            outbox.retry(request.id);
            await courier?.drain();
        } else if (request.action === "send") {
            await courier?.drain();
        }
        return { ok: true, items: outbox.visible(), count: outbox.count() };
    });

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
        const current = store;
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
                if (database && asking.length > 0) {
                    const rows = await database.query<{ id: string; type: string }>(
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
                log.warn({ err: error }, "could not break the local copy down by type");
                return undefined;
            } finally {
                measuring = undefined;
            }
        })();
        return measuring;
    };

    ipcMain.handle("note:offline", async (_event, next: unknown) => {
        if (next !== undefined) {
            const policy = parsePolicy(next);
            if (!policy) {
                return { ok: false, message: "That is not an offline setting." };
            }
            session?.setPolicy(policy);
            // Applied at once rather than on the next tick of the timer: somebody who has just turned
            // the local copy off means now, and somebody who has just lowered the limit wants the
            // disk back.
            store?.enforce(policy);
            // And the walk, which is the other half of the same immediacy: somebody who has just
            // asked for everything is watching the settings line to see it start.
            if (policy.mode === "all") {
                backfill?.start();
                // And the files, which are the socket's half of the same immediacy (ADR 0140). The
                // listings arrive with the rows, and the rows are asked for once per connection — so
                // a copy switched on mid-connection has to ask again or wait for a reconnection that
                // may be days away.
                gateway?.askAgain();
            } else {
                backfill?.stop("The setting changed, so it stopped where it was.");
            }
            // The plugins' code follows the same immediacy, in both directions: turning the copy on
            // starts fetching it now rather than in five minutes, and turning it off has already
            // thrown it away with everything else.
            if (policy.mode !== "nothing") {
                void pluginAssets?.run();
            }
        }
        return {
            ok: true,
            policy: session?.policy() ?? null,
            // Reported so the settings dialog can show what the setting has actually cost.
            usage: store?.size() ?? { bytes: 0, rows: 0 },
            available: sealer !== undefined,
            // Whose copy is open, and how many other accounts keep one here (ADR 0112).
            account: copyAccount ?? null,
            others: otherCopies(app.getPath("userData")),
            // What the copy is doing about it, so "Everything" is visibly a thing that happens
            // rather than a checkbox that goes quiet.
            backfill: backfill ? withTotal(backfill.progress(), backfill.completedAt()) : null,
            // And the plugins' own code, which is the half that decides whether what was copied can
            // be *opened* with no server (ADR 0105).
            plugins: pluginAssets ? pluginAssets.progress() : null,
            // A restore in flight, if there is one. A field added to an IPC answer after 1.0.0 is
            // optional for ever — an older shell simply does not draw it (CLAUDE.md, "Releasing") —
            // and the fields here are 1.0.0's own, which every shell that can load at all expects.
            restore: restoring ? { ...restoring } : null,
            // The files, which are a different question from the rows (ADR 0140): a copy holding
            // every container and none of their images is one that looks finished and cannot draw a
            // thing. Absent in an app older than the field, and the panel says so rather than zero.
            files: blobCopy?.progress(),
            // And the *other* code check: the shell's own. It is reported here rather than through
            // `note:info`, which is asked once, because this is the answer a panel polls — and where
            // the shell comes from is a thing that moves during a launch, not a fact about it.
            shell: shellSource?.report() ?? null,
            // What that copy holds by container type (ADR 0163), for Settings → Storage. Absent when it
            // could not be measured, which the panel says rather than drawing zeroes.
            storage: await measureStorage()
        };
    });

    /**
     * The updater (ADR 0101). Created after the origin, because it takes its credential from it.
     *
     * Every call answers with the whole state rather than an acknowledgement, so the settings panel
     * is a rendering of `UpdateState` and never has to reconstruct one from a sequence of events it
     * might have missed while it was closed.
     */
    ipcMain.handle("note:update", async (_event, command: unknown) => {
        if (!updater) {
            return { state: "unsupported", reason: "The updater is not running" };
        }
        const action = typeof command === "object" && command && "action" in command ? command.action : undefined;
        if (action === "check") {
            return updater.check();
        }
        if (action === "download") {
            return updater.download();
        }
        if (action === "install") {
            // Noted before it happens: an installer is now waiting for this process to exit, and the
            // last thing it should meet is a quit this app is holding open for a checkpoint.
            installing = true;
            // And nothing may hide instead of closing. On macOS the updater closes every window
            // *before* `before-quit` is emitted, so the flag that event sets would arrive too late.
            quitting = true;
            updater.install();
            return updater.current();
        }
        return updater.current();
    });

    /**
     * Settings → Desktop app → Quit Note: the tray's "Quit Note", for somebody who never finds the
     * tray. Closing the last window only hides it, so without this a person has no way from inside
     * the app to stop it. The flag is raised first for the same reason the install above raises it —
     * nothing may hide instead of closing on the way out. A downloaded update still installs on this
     * quit (ADR 0104), exactly as it does on the tray's.
     */
    ipcMain.on("note:quit", () => {
        quitting = true;
        app.quit();
    });

    ipcMain.handle("note:info", () => ({
        contract: nativeContract,
        version: app.getVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        server: session?.serverUrl() ?? null,
        outdated: shellSource?.outdated ?? null,
        update: updater?.current() ?? { state: "idle" }
    }));

    /**
     * Everything this process believes about the server, in one object, with the log behind it.
     *
     * **For handing over.** Three rounds of a reconnection fault went by on reasoning about what the
     * app *must* be doing, each one wrong in a way the app itself could have settled in a sentence —
     * and none of it was visible from the window, because the half that knows is this one. The shell
     * puts this beside its own state under Settings → Diagnostics, behind one Copy button.
     *
     * The log is the ring rather than the file: it holds every level regardless of what the file is
     * set to, so a fault that has already happened is still there to be sent without anybody having
     * turned anything on first.
     */
    /**
     * Whether this app has a live socket to the server, for the connection indicator.
     *
     * `null` when there is no gateway at all — an installation with no local copy forwards the
     * socket, so the window's own socket *is* the answer and the shell should go on reading it.
     */
    ipcMain.handle("note:server", () => (gateway ? gateway.online : null));

    /**
     * Turns the file log up and down while the app is running.
     *
     * `debug` is every request this proxy handles, which is the level anybody actually wants when
     * something is wrong and far too much to leave on. The file rotates at eight megabytes and keeps
     * one previous, so leaving it on is a decision somebody can make without it being a decision
     * about their disk.
     */
    ipcMain.on("note:theme", (event, dark: unknown) => {
        // Windows and Linux only: on macOS the traffic lights are the system's own and follow the
        // system appearance, and there is nothing to set. The buttons of the window whose shell said
        // so: each window has its own shell, and they change theme one at a time.
        const window = BrowserWindow.fromWebContents(event.sender);
        if (process.platform === "darwin" || !window || window.isDestroyed()) {
            return;
        }
        window.setTitleBarOverlay({
            color: "#00000000",
            symbolColor: dark ? "#a1a1aa" : "#52525b",
            height: titleBarHeight
        });
    });

    /**
     * Says something through the operating system, because the person is not looking at the window.
     *
     * The shell decides *whether* — it holds the row, it knows whether the centre is open in front of
     * somebody, and ADR 0053 settles that the notification exists at all because a workflow the user
     * drew says so. This decides nothing except how to draw it and what a click means.
     *
     * Answers what happened rather than nothing: a shell that cannot tell "shown" from "this machine
     * has no notification service" has no way to fall back, and no way to say so in diagnostics.
     */
    ipcMain.handle("note:notify", (_event, value: unknown) => {
        if (!notifications) {
            return { shown: false, reason: "unsupported" };
        }
        const input = (value ?? {}) as Record<string, unknown>;
        const request: NativeNotificationRequest = {
            id: typeof input.id === "string" ? input.id : "",
            title: typeof input.title === "string" ? input.title : "",
            ...(typeof input.body === "string" && { body: input.body }),
            ...(input.silent === true && { silent: true })
        };
        return notifications.show(request);
    });

    /**
     * The download list and what can be done to a row (ADR 0194). The page names a row by its id and
     * never by a path: what a path is, and whether a file may be run, is decided here.
     */
    ipcMain.handle("note:downloads", (_event, value: unknown) => {
        if (!downloads) {
            return [];
        }
        const input = (value ?? {}) as Record<string, unknown>;
        const id = typeof input.id === "string" ? input.id : "";
        const action = input.action;
        const command: DownloadCommand =
            action === "open" || action === "reveal" || action === "cancel" || action === "clear"
                ? { action, id }
                : action === "clearAll"
                  ? { action }
                  : { action: "list" };
        return downloads.command(command);
    });

    ipcMain.handle("note:controls-rect", () => {
        if (process.platform === "darwin") {
            // Traffic lights, on the left, at the position `createWindow` puts them.
            return { side: "left", width: 84, height: titleBarHeight };
        }
        return { side: "right", width: 138, height: titleBarHeight };
    });
}

// Launching the app again is also the way back to a hidden window where the tray is not drawn.
app.on("second-instance", () => {
    reveal();
});

/**
 * The start of a real quit, whoever asked for it. Only a flag: the teardown stays on `will-quit` (see
 * the comment there), because this event can still be cancelled.
 */
app.on("before-quit", () => {
    quitting = true;
});

/**
 * Waking up, which is the moment everything on the other side of the gap may be gone.
 *
 * A machine that has slept comes back with sockets that nothing closed, and the backoff underneath
 * them is a guess made before it went to sleep. Nothing is logged here: the point is the nudge.
 */
function watchPower(): void {
    powerMonitor.on("resume", () => gateway?.serverAnswered());
    powerMonitor.on("unlock-screen", () => gateway?.serverAnswered());
    // The machine is shutting down (Linux, macOS). Windows' logout does not pass through `before-quit`
    // either, and closes each window with `session-end` first — both are quits, and a hidden window
    // must not be what a shutdown waits on.
    powerMonitor.on("shutdown", () => {
        quitting = true;
    });
}

app.on("browser-window-created", (_event, window) => {
    window.on("session-end", () => {
        quitting = true;
    });
});

app.on("window-all-closed", () => {
    // macOS keeps the application running with no windows; everywhere else closing the window is
    // quitting, and a background process nobody asked for is a process nobody can find.
    //
    // With a tray the last window hides rather than closes (`closeOrHide`), so this is reached only on
    // the way out, where quitting again is harmless. Without one it is still what closing the window
    // means, for the same reason: the tray is the only thing that makes a windowless app findable.
    if (process.platform !== "darwin") {
        app.quit();
    }
});

app.on("activate", () => {
    // A click on the Dock icon: bring back the window, hidden or not, or open one if there is none.
    reveal();
});

/**
 * **The teardown is on `will-quit`, and that is the whole of this comment.**
 *
 * It used to be on `before-quit`, which is the event that can be *cancelled* — by this handler, for
 * the last checkpoint, and by anything else in the process that has an opinion. A cancelled quit then
 * left an app that was still running, still serving its window, and had already closed its local
 * copy, its outbox and its socket to the server. Every offline answer after that point was a 503 and
 * nothing said why. It is in a log from a real machine, two minutes after a clean launch:
 *
 * ```
 * 19:31:46 info nothing came back within the deadline …            path=/api/health
 * 19:32:45 warn the local copy could not be read  database is not open  path=/api/health
 * ```
 *
 * `will-quit` fires only once the quit is actually going to happen, and it can still be held for the
 * checkpoint the same way. So the app is either fully alive or on its way out, and never the
 * half-dismantled thing in between.
 */
app.on("will-quit", (event) => {
    if (shuttingDown) {
        // A second quit while the first is still closing the copy (the tray again, the operating
        // system). Everything here has already run once and several of these throw if asked twice.
        return;
    }
    shuttingDown = true;
    clearInterval(enforcing);
    downloads?.flush();
    // The helper exits on its own when this process goes — it watches the pipe — but saying so is
    // what makes the gateway free the session now rather than when it times out.
    vpn?.stop();
    updater?.stop();
    void origin?.stop();

    /**
     * The copy, and with it the last checkpoint — the one thing here that cannot finish synchronously.
     *
     * The quit is held for it — otherwise every session ends by throwing away whatever arrived since
     * the last timer, and the index would be a little behind the copy on every launch. Held for at
     * most a few seconds: this is a cache, and a cache is never worth a window that will not close.
     */
    const closing = closeCopy();
    if (!closing || installing) {
        log.info({ installing }, "quitting");
        return;
    }
    event.preventDefault();
    log.info("quitting; closing the local copy first");
    /*
     * And then `app.exit`, not `app.quit` a second time. A quit can be refused — by anything in the
     * process with an opinion, on either of its events — and a refused quit *here* is the worst state
     * this app has: every window gone, the origin stopped and the copy closed, and a process that goes
     * on running. Task Manager shows it; launching the app again finds it (the single-instance lock is
     * still held) and opens a window on an origin that is no longer listening, which is a blank page.
     * It was reported exactly so: "three Note processes remain, I have to quit again", and "a fully
     * blank screen when I open it again". Nothing is left to ask by this point, so nothing is asked.
     * `exit` still emits `quit`, which is what installs a downloaded update (ADR 0104).
     *
     * The deadline is not `unref`'d, for the same reason: it is the one thing that must still fire
     * when everything else in the process has stopped.
     */
    const started = Date.now();
    let exited = false;
    const exit = (outcome: string): void => {
        if (exited) {
            return;
        }
        exited = true;
        log.info({ ms: Date.now() - started }, outcome);
        app.exit(0);
    };
    closing.then(
        () => exit("closed the local copy; exiting"),
        (error: unknown) => {
            log.warn({ err: error }, "the local copy did not close cleanly");
            exit("exiting");
        }
    );
    setTimeout(() => exit("the local copy took too long to close; exiting without it"), 5_000);
});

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
 * deferrable (ADR 0131). Both carry `deferrable`; only one of them is theirs to read.
 */
function deferrableActions(pluginId: string): string[] {
    const cached = store?.get(url("pluginRuntime"));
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

/** What the plugin registry was at when the socket last said, and what the copy did about it. */
const registryVersionKey = "plugin-registry-version";
const pluginAssetsKey = "plugin-assets";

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

if (singleInstance) {
    app.whenReady().then(start, (error: unknown) => {
        log.error({ err: error }, "the desktop app could not start");
        app.quit();
    });
}
