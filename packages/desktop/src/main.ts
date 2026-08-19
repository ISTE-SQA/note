import { app, BrowserWindow, dialog, ipcMain, safeStorage } from "electron";
import { join } from "node:path";
import { createLogger } from "./logger.js";
import { LocalOrigin, type RunningOrigin } from "./origin.js";
import { Session, sessionFile } from "./session.js";
import { nativeContract, ShellSource } from "./shell-source.js";
import { loadKey } from "./store/crypto.js";
import { LocalStore, type OfflinePolicy } from "./store/store.js";
import { Outbox } from "./store/outbox.js";
import { OfflineContainers } from "./store/containers.js";
import { LocalSearch } from "./store/search.js";
import { Snapshots } from "./store/snapshot.js";
import { restore } from "./sync/restore.js";
import { Courier } from "./sync/courier.js";
import { LocalDocuments } from "./sync/documents.js";
import { SyncGateway } from "./sync/gateway.js";
import { createWindow, preloadPath } from "./window.js";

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
let documents: LocalDocuments | undefined;
let outbox: Outbox | undefined;
let search: LocalSearch | undefined;
let snapshots: Snapshots | undefined;
let offlineContainers: OfflineContainers | undefined;
let courier: Courier | undefined;
let enforcing: ReturnType<typeof setInterval> | undefined;

async function start(): Promise<void> {
    session = new Session(sessionFile(app.getPath("userData")), safeStorage, log);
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
        search = new LocalSearch(store, documents, log);
        snapshots = new Snapshots(store, documents, session, log);
        gateway = new SyncGateway({ session, documents, log });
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
        ...(store && { store }),
        ...(gateway && { gateway }),
        ...(search && { search }),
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
        window = undefined;
    });
}

function registerHandlers(): void {
    ipcMain.handle("note:configure", async (_event, value: unknown) => {
        if (typeof value !== "string" || value.trim() === "") {
            return { ok: false, message: "Enter the address of your Note server." };
        }
        let url: URL;
        try {
            url = new URL(/^https?:\/\//i.test(value.trim()) ? value.trim() : `https://${value.trim()}`);
        } catch {
            return { ok: false, message: "That does not look like a web address." };
        }

        // Asked before it is stored: a typo saved is a typo the next launch inherits, and "is there a
        // Note server here" is one request. The health probe is unauthenticated by design — it is
        // what the container orchestrator reads — so this works before anybody has signed in.
        try {
            const response = await fetch(new URL("/api/health", url), { signal: AbortSignal.timeout(8000) });
            if (!response.ok) {
                return { ok: false, message: `The server answered ${response.status}. Is that the right address?` };
            }
        } catch (error) {
            log.warn({ err: error, url: url.origin }, "could not reach the configured server");
            return { ok: false, message: "Could not reach a Note server at that address." };
        }

        const changing = session?.serverUrl() !== url.origin;
        session?.setServerUrl(url.origin);
        if (changing) {
            // Another instance's data is not this one's, and the shell caches are keyed by server
            // anyway. Dropping it here is what stops a switch leaving rows nothing can ever answer.
            store?.clear();
        }
        await shellSource?.refresh();
        // The window is showing the setup page; the shell is a navigation away, on the same origin.
        if (window && running) {
            await window.loadURL(running.url);
        }
        return { ok: true };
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
        }
        return {
            ok: true,
            policy: session?.policy() ?? null,
            // Reported so the settings dialog can show what the setting has actually cost.
            usage: store?.size() ?? { bytes: 0, rows: 0 },
            available: store !== undefined
        };
    });

    ipcMain.handle("note:info", () => ({
        contract: nativeContract,
        version: app.getVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        server: session?.serverUrl() ?? null,
        outdated: shellSource?.outdated ?? null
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

app.on("window-all-closed", () => {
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

app.on("before-quit", () => {
    clearInterval(enforcing);
    courier?.stop();
    outbox?.close();
    // Anything typed in the last few seconds, before the process goes. The debounce that keeps a
    // burst of keystrokes from being a burst of writes is exactly what would lose them here.
    documents?.flush();
    gateway?.close();
    void origin?.stop();
    store?.close();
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
