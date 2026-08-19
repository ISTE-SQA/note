import { app, BrowserWindow, ipcMain, safeStorage } from "electron";
import { join } from "node:path";
import { createLogger } from "./logger.js";
import { LocalOrigin, type RunningOrigin } from "./origin.js";
import { Session, sessionFile } from "./session.js";
import { nativeContract, ShellSource } from "./shell-source.js";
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
    origin = new LocalOrigin({ session, shell: shellSource, log });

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

        session?.setServerUrl(url.origin);
        await shellSource?.refresh();
        // The window is showing the setup page; the shell is a navigation away, on the same origin.
        if (window && running) {
            await window.loadURL(running.url);
        }
        return { ok: true };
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
    void origin?.stop();
});

if (singleInstance) {
    app.whenReady().then(start, (error: unknown) => {
        log.error({ err: error }, "the desktop app could not start");
        app.quit();
    });
}
