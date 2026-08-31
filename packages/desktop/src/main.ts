import { app, BrowserWindow, dialog, ipcMain, powerMonitor, safeStorage } from "electron";
import { join } from "node:path";
import { createLogger } from "./logger.js";
import { LocalOrigin, type RunningOrigin } from "./origin.js";
import { Session, sessionFile } from "./session.js";
import { nativeContract, ShellSource } from "./shell-source.js";
import { loadKey } from "./store/crypto.js";
import { LocalStore, type OfflinePolicy } from "./store/store.js";
import { Outbox } from "./store/outbox.js";
import { Backfill } from "./store/backfill.js";
import { PluginAssets } from "./store/plugin-assets.js";
import { OfflineContainers } from "./store/containers.js";
import { LocalDatabase } from "./store/database.js";
import { Projection } from "./store/projection.js";
import { LocalSearch } from "./store/search.js";
import { Snapshots } from "./store/snapshot.js";
import { restore } from "./sync/restore.js";
import { Courier } from "./sync/courier.js";
import { LocalDocuments } from "./sync/documents.js";
import { SyncGateway } from "./sync/gateway.js";
import { Updater } from "./updater.js";
import { createWindow, preloadPath } from "./window.js";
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

let origin: LocalOrigin | undefined;
let running: RunningOrigin | undefined;
let session: Session | undefined;
let shellSource: ShellSource | undefined;
let window: BrowserWindow | undefined;
let store: LocalStore | undefined;
let gateway: SyncGateway | undefined;
let updater: Updater | undefined;
let documents: LocalDocuments | undefined;
let outbox: Outbox | undefined;
let search: LocalSearch | undefined;
let database: LocalDatabase | undefined;
let projection: Projection | undefined;
let snapshots: Snapshots | undefined;
let offlineContainers: OfflineContainers | undefined;
let backfill: Backfill | undefined;
let backfilling: ReturnType<typeof setInterval> | undefined;
let pluginAssets: PluginAssets | undefined;
let copyingPlugins: ReturnType<typeof setInterval> | undefined;
let courier: Courier | undefined;
let vpn: VpnRoute | undefined;
let enforcing: ReturnType<typeof setInterval> | undefined;
let checkpointing: ReturnType<typeof setInterval> | undefined;
/** Set by the first `will-quit`, so the teardown below runs once rather than once per pass. */
let shuttingDown = false;
/**
 * Whether an installer is waiting for this process to go (ADR 0104).
 *
 * It changes one decision, and the reasoning is worth keeping: the quit is normally held for a last
 * checkpoint of the index, and the index is a **cache** — it can be rebuilt from the copy on the next
 * launch. A running installer cannot wait, and an application that lingers in front of one is how a
 * half-replaced installation happens. So when these two want different things, the installer wins.
 */
let installing = false;
/** The last thing the updater said, so the log carries changes rather than a metronome. */
let lastUpdateSaid = "";

async function start(): Promise<void> {
    session = new Session(sessionFile(app.getPath("userData")), safeStorage, log);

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
        onChange: () => window?.webContents.send("note:vpn-changed")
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
    // The local copy (ADR 0041). Absent when the operating system offers no keyring to hold its key:
    // the app then runs online-only, which is a refusal rather than a silent downgrade of the one
    // thing somebody asked for when they chose to keep a copy.
    const sealer = loadKey(safeStorage, session.storeKey(), (value) => session!.rememberStoreKey(value));
    if (sealer) {
        store = new LocalStore(join(app.getPath("userData"), "local", "store.sqlite"), sealer, log);
    } else {
        log.warn("no OS keyring; this machine keeps no local copy");
    }

    // The peer in the middle (ADR 0042). It needs somewhere to keep documents, so it exists only
    // where the local copy does — an installation that keeps nothing forwards the socket instead, and
    // is exactly as offline-capable as a browser tab, which is what "nothing" means.
    if (store && sealer) {
        documents = new LocalDocuments(store, log);
        /**
         * The local copy's database (ADR 0061), and the index that lives in it.
         *
         * Started here and **not awaited**. Reading a checkpoint back is about a quarter of a second
         * and a cold boot is a second and a bit; neither is time a window should spend not existing.
         * Nothing on the launch path searches, and every query inside waits for the open on its own.
         */
        database = new LocalDatabase(join(app.getPath("userData"), "local", "index.pglite"), sealer, log);
        projection = new Projection(database, store, documents, log);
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
        snapshots = new Snapshots(store, documents, session, log);
        gateway = new SyncGateway({
            session,
            documents,
            log,
            route: vpn,
            // The window's socket ends in this process, so it is open whether or not there is a
            // server and the shell cannot tell the difference from where it stands. This is the only
            // way it ever finds out.
            onChange: (online) => window?.webContents.send("note:server-changed", online),
            // Kept beside the copy rather than in the session file: it describes what is in the
            // store, and it dies with the store's contents (see `LocalStore.clear`).
            registryVersion: {
                read: () => {
                    const written = Number(store!.meta(registryVersionKey));
                    return Number.isInteger(written) && written >= 0 ? written : undefined;
                },
                write: (version) => {
                    store!.setMeta(registryVersionKey, String(version));
                    // Called only when the number actually moved, which makes it the one moment
                    // there is anything to do: a plugin was installed, upgraded, enabled or
                    // disabled. The timer below is then only a safety net for a socket that never
                    // connected, rather than the way this is normally noticed.
                    void pluginAssets?.run();
                }
            }
        });
        outbox = new Outbox(join(app.getPath("userData"), "local", "outbox.sqlite"), sealer, log);
        offlineContainers = new OfflineContainers(store, documents, outbox, log);
        courier = new Courier({
            session,
            outbox,
            log,
            // The only place an access token ever appears in this process is the socket's hello, and
            // the gateway is what sees it. A courier with no token waits, which is the same thing it
            // does with no network.
            token: () => gateway?.token,
            store,
            onChange: () => window?.webContents.send("note:outbox-changed")
        });
        courier.start();
        // Something may have been waiting since the last time this machine was on. Tried once at
        // startup rather than only on the sweep, so opening the app is enough to send it.
        setTimeout(() => void courier?.drain(), 2_000).unref?.();
    }

    origin = new LocalOrigin({
        session,
        shell: shellSource,
        log,
        route: vpn,
        ...(store && { store }),
        ...(gateway && { gateway }),
        ...(search && { search }),
        ...(projection && { projection }),
        ...(offlineContainers && { containers: offlineContainers }),
        ...(outbox && {
            outbox: {
                queue: outbox,
                // Which actions may wait is the plugin's declaration, read from the registry the
                // shell has already fetched — which the local copy is holding, so this works with no
                // server, which is the only time it is asked.
                deferrable: (pluginId, action) => deferrableActions(pluginId).includes(action)
            }
        })
    });

    updater = new Updater({
        session,
        origin,
        log,
        onChange: (state) => {
            // In the log as well as in the window. An update installs itself on the way out
            // (ADR 0104), so "what was the updater doing" is a question about anything that happened
            // around a quit — and it was answerable only from a panel nobody had open at the time.
            //
            // Only when it *changes*, which is what the callback's name promised and the first
            // version of this did not honour: offline, it repeated the same sentence every thirty
            // seconds and made a log of a ten-minute outage twice as long for no information at all.
            const said = JSON.stringify(state);
            if (said !== lastUpdateSaid) {
                lastUpdateSaid = said;
                log.info({ update: state }, "the updater changed its mind");
            }
            window?.webContents.send("note:update-changed", state);
        }
    });
    updater.start();
    watchPower();

    /**
     * The "Everything" walk (ADR 0041), when that is the setting.
     *
     * Considered on a timer rather than started once, for the same reason the updater waits: it goes
     * through the proxy carrying the window's own bearer, and at launch the window has not made a
     * request yet. A pass that finds no credential stops without a watermark, so the next tick picks
     * it up — and a pass that finished recently is left alone rather than re-walked, which is what
     * makes a frequent tick free.
     */
    if (store) {
        backfill = new Backfill({
            warm: (path) => origin!.warm(path),
            held: (path) => origin!.held(path),
            keep: (path, contentType, body) => origin!.keep(path, contentType, body),
            store,
            ...(documents && { documents }),
            log,
            // Only the ends of a pass: `report` fires on every request, and a line per request in
            // the log would be the copy's own noise drowning out everything it was copying past.
            onProgress: (progress) => {
                if (progress.state !== "running") {
                    log.info({ ...progress }, "the local copy's pass ended");
                }
            }
        });
        const consider = (): void => {
            if (session?.policy().mode !== "all") {
                return;
            }
            const last = backfill?.completedAt();
            if (last && Date.now() - Date.parse(last) < 6 * 60 * 60 * 1000) {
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
         * Its own timer, and a slow one. A pass over a bundle that is already here is an indexed
         * lookup per file and nothing else, so the cost of asking often is nearly zero — but the
         * answer only changes when a plugin is installed or upgraded, so there is no reason to ask
         * often either. Five minutes picks up an upgrade while somebody is still at the machine.
         */
        pluginAssets = new PluginAssets({
            warm: (path) => origin!.warm(path),
            holds: (path) => origin!.holds(path),
            registry: () => readRegistry(store!),
            // The socket is told when the plugins change, so nothing here has to go and look.
            version: () => gateway?.registryVersion,
            watermark: {
                read: () => store!.meta(pluginAssetsKey),
                write: (value) => store!.setMeta(pluginAssetsKey, value)
            },
            log
        });
        const copyPlugins = (): void => {
            if (session?.policy().mode === "nothing") {
                return;
            }
            void pluginAssets?.run();
        };
        setTimeout(copyPlugins, 25_000).unref?.();
        copyingPlugins = setInterval(copyPlugins, 5 * 60_000);
        copyingPlugins.unref?.();
    }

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

    /**
     * The database's checkpoint (ADR 0061), on a timer for the same reason eviction is.
     *
     * A dump is the whole database compressed — about a quarter of a second for a few thousand rows —
     * so it happens on a cadence rather than per write, and only when something has changed. What a
     * crash costs is therefore up to this interval's worth of *cache*, which is a rebuild.
     */
    checkpointing = setInterval(() => {
        void database?.checkpoint().catch((error: unknown) => {
            log.warn({ err: error }, "could not checkpoint the local database");
        });
    }, 30_000);
    checkpointing.unref?.();

    // The tunnel, if the settings ask for one. Awaited rather than left running, so that the shell
    // request below goes through it instead of failing and falling back to the bundled floor.
    await vpn.refresh();

    // Before the window, so the first paint is the newest shell rather than the previous one being
    // replaced a second later. It is bounded and it is allowed to fail; see `ShellSource.refresh`.
    await shellSource.refresh();
    running = await origin.start();

    registerHandlers();
    open();
}

function open(): void {
    if (!running || !session) {
        return;
    }
    // With no server configured there is nothing to load a shell from, so the first-run page is what
    // the window opens on. Either way the navigation carries the launch secret, which is what earns
    // the page the cookie its subresources are let through with.
    const url = new URL(running.url);
    if (!session.serverUrl()) {
        url.pathname = "/__setup";
    }
    window = createWindow({
        url: url.toString(),
        secret: running.secret,
        titleBarHeight,
        preload: preloadPath(),
        development
    });
    window.on("closed", () => {
        log.info("the window closed");
        window = undefined;
    });
    /*
     * The three ways a window stops working without anybody closing it.
     *
     * A renderer that has gone is a window that will never ask for anything again, which from the
     * main process's side looks exactly like a person who has stopped using the app — and the local
     * origin goes on answering nobody. None of it was in the log.
     */
    window.webContents.on("render-process-gone", (_event, details) =>
        log.error({ reason: details.reason, exitCode: details.exitCode }, "the window's renderer is gone")
    );
    window.webContents.on("unresponsive", () => log.warn("the window stopped responding"));
    window.webContents.on("responsive", () => log.info("the window is responding again"));
    window.webContents.on("did-fail-load", (_event, code, description, url) =>
        log.warn({ code, description, url }, "the window could not load something")
    );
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
    return session.setVpn(settings, password);
}

function registerHandlers(): void {
    ipcMain.handle("note:configure", async (_event, value: unknown) => {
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
        }
        // The server may have moved to or from somewhere the VPN is needed for, and the tunnel's
        // list of what it may dial is built from the address that was just saved.
        await vpn?.refresh();
        await shellSource?.refresh();
        // The window is showing the setup page; the shell is a navigation away, on the same origin.
        if (window && running) {
            await window.loadURL(running.url);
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
            return { ok: true, check: snapshots.check() };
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
            return { ok: true, snapshot: snapshots.write(join(chosen.filePaths[0], `note-snapshot-${stamp}`)) };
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
            const read = Snapshots.read(chosen.filePaths[0]);
            const progress = await restore({
                serverUrl: server,
                token,
                containers: read.containers,
                rootId: request.rootId,
                log,
                // Every container that now exists gets its document pushed by the ordinary peer
                // machinery: subscribe, be told what the server has, send the difference (ADR 0042).
                onRestored: (containerId) => gateway?.adopt(containerId)
            });
            return { ok: true, restore: { ...progress, damaged: read.damaged } };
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
        return { ok: true, items: outbox.all(), count: outbox.count() };
    });

    ipcMain.handle("note:offline", (_event, next: unknown) => {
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
            available: store !== undefined,
            // What the copy is doing about it, so "Everything" is visibly a thing that happens
            // rather than a checkbox that goes quiet.
            backfill: backfill ? { ...backfill.progress(), completedAt: backfill.completedAt() } : null,
            // And the plugins' own code, which is the half that decides whether what was copied can
            // be *opened* with no server (ADR 0105).
            plugins: pluginAssets ? pluginAssets.progress() : null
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
            log.info("installing an update; this app is on its way out");
            updater.install();
            return updater.current();
        }
        return updater.current();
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
    /**
     * A line from the window, in the app's own log.
     *
     * Trusted no further than it is: a string, capped, marked as having come from the window. It is
     * the shell's `trail` — reachability and socket transitions, probe outcomes — and having it
     * beside this process's own lines, on the same clock, is what makes a single file enough.
     */
    ipcMain.on("note:record", (_event, line: unknown) => {
        if (typeof line === "string" && line.length > 0) {
            log.info({ from: "window" }, line.slice(0, 500));
        }
    });

    ipcMain.handle("note:log", (_event, level: unknown) => {
        if (level === "debug" || level === "info" || level === "warn" || level === "error") {
            log.setLevel?.(level);
        }
        return { level: log.level?.() ?? "info", file: log.file?.() ?? null };
    });

    ipcMain.handle("note:diagnostics", () => ({
        app: {
            version: app.getVersion(),
            contract: nativeContract,
            electron: process.versions.electron,
            chrome: process.versions.chrome,
            platform: `${process.platform}-${process.arch}`,
            packaged: app.isPackaged,
            uptimeSeconds: Math.round(process.uptime())
        },
        server: session?.serverUrl() ?? null,
        origin: origin?.diagnostics() ?? null,
        // **Where this process's requests go.** The VPN replaces the HTTP client every `fetch` uses
        // (`setGlobalDispatcher`), so a report that does not say whether it is up is a report missing
        // the answer to "why does nothing get through while the socket is fine".
        vpn: vpn?.status() ?? null,
        gateway: gateway?.diagnostics() ?? null,
        outbox: outbox?.count() ?? null,
        update: updater?.current() ?? null,
        shell: { outdated: shellSource?.outdated ?? null, build: shellSource?.build ?? null },
        log: { file: log.file?.() ?? null, level: log.level?.() ?? null, recent: log.recent?.() ?? [] }
    }));

    ipcMain.on("note:theme", (_event, dark: unknown) => {
        // Windows and Linux only: on macOS the traffic lights are the system's own and follow the
        // system appearance, and there is nothing to set.
        if (process.platform === "darwin" || !window) {
            return;
        }
        window.setTitleBarOverlay({
            color: "#00000000",
            symbolColor: dark ? "#a1a1aa" : "#52525b",
            height: titleBarHeight
        });
    });

    ipcMain.handle("note:controls-rect", () => {
        if (process.platform === "darwin") {
            // Traffic lights, on the left, at the position `createWindow` puts them.
            return { side: "left", width: 84, height: titleBarHeight };
        }
        return { side: "right", width: 138, height: titleBarHeight };
    });
}

app.on("second-instance", () => {
    if (window) {
        if (window.isMinimized()) {
            window.restore();
        }
        window.focus();
    }
});

/**
 * Sleep, and the other things the operating system does to a running app.
 *
 * **A machine that has slept wakes with every socket dead on the far side and nothing having closed
 * them**, which is the exact shape of every fault in this area, and until now the log could not tell
 * that apart from a network that had simply gone. `powerMonitor` is the only thing that can say it.
 * Resuming is also worth acting on rather than only recording: it is the same "something just
 * changed, do not sit on a backoff" moment as the browser saying the network is back.
 */
function watchPower(): void {
    const said = (event: string): void => log.info({ event }, "the operating system said something about power");
    // One at a time rather than a loop: each of these has its own signature, and `shutdown` is
    // handed an event it may cancel.
    powerMonitor.on("suspend", () => said("suspend"));
    powerMonitor.on("lock-screen", () => said("lock-screen"));
    powerMonitor.on("shutdown", () => said("shutdown"));
    powerMonitor.on("resume", () => {
        said("resume");
        // Everything on the other side of that gap may be gone without having said so, and the
        // backoff underneath it is a guess made before the machine went to sleep.
        gateway?.serverAnswered();
    });
    powerMonitor.on("unlock-screen", () => {
        said("unlock-screen");
        gateway?.serverAnswered();
    });
}

app.on("window-all-closed", () => {
    log.info("the last window closed");
    // macOS keeps the application running with no windows; everywhere else closing the window is
    // quitting, and a background process nobody asked for is a process nobody can find.
    if (process.platform !== "darwin") {
        app.quit();
    }
});

app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
        open();
    }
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
app.on("before-quit", () => {
    // Deliberately does nothing but say so. Whatever asked — a closed window, the installer on the
    // way out (ADR 0104), the operating system — this line is the start of the story that the next
    // one finishes, and until now the log was silent about all of it.
    log.info({ shuttingDown }, "asked to quit");
});

app.on("quit", (_event, code) => log.info({ code }, "quit"));

app.on("will-quit", (event) => {
    if (shuttingDown) {
        // The second pass, from the `app.quit()` below. Everything here has already run once and
        // several of these throw if they are asked twice.
        log.info("quitting");
        return;
    }
    shuttingDown = true;
    log.info("shutting down: closing the copy, the outbox and the socket");
    clearInterval(enforcing);
    clearInterval(backfilling);
    clearInterval(copyingPlugins);
    backfill?.stop("The app is closing.");
    clearInterval(checkpointing);
    courier?.stop();
    // The helper exits on its own when this process goes — it watches the pipe — but saying so is
    // what makes the gateway free the session now rather than when it times out.
    vpn?.stop();
    outbox?.close();
    // Anything typed in the last few seconds, before the process goes. The debounce that keeps a
    // burst of keystrokes from being a burst of writes is exactly what would lose them here.
    documents?.flush();
    gateway?.close();
    updater?.stop();
    void origin?.stop();
    store?.close();

    /**
     * The last checkpoint, which is the one thing here that cannot finish synchronously.
     *
     * The quit is held for it — otherwise every session ends by throwing away whatever arrived since
     * the last timer, and the index would be a little behind the copy on every launch. Held for at
     * most a few seconds: this is a cache, and a cache is never worth a window that will not close.
     */
    const closing = database?.close();
    database = undefined;
    if (!closing || installing) {
        return;
    }
    event.preventDefault();
    const deadline = new Promise((resolve) => setTimeout(resolve, 5_000).unref?.());
    void Promise.race([closing, deadline]).finally(() => app.quit());
});

/**
 * Which of a plugin's actions may be queued, from the registry the local copy is holding.
 *
 * Read out of the cached `/api/plugins` answer rather than from a list here, because it is the
 * plugin's declaration and this process must not have an opinion about it. No cached registry means
 * no deferring — which is right: a machine that has never reached the server has nothing to send.
 */
function deferrableActions(pluginId: string): string[] {
    const cached = store?.get("/api/plugins");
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

/**
 * The plugin registry as the copy last saw it, for the pass that copies their code with no server.
 *
 * Read straight out of the store rather than through the proxy, because the question it answers —
 * "how much of the plugins' code is here" — has a true answer offline and a panel that cannot give
 * it goes blank exactly when somebody is checking whether they can work.
 */
function readRegistry(store: LocalStore): { id: string; enabled: boolean }[] | undefined {
    const held = store.get("/api/plugins");
    if (!held) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(held.body.toString("utf8")) as unknown;
        return Array.isArray(parsed) ? (parsed as { id: string; enabled: boolean }[]) : undefined;
    } catch {
        return undefined;
    }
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

if (singleInstance) {
    app.whenReady().then(start, (error: unknown) => {
        log.error({ err: error }, "the desktop app could not start");
        app.quit();
    });
}
