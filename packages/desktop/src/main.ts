import {
    app,
    BrowserWindow,
    dialog,
    ipcMain,
    Notification,
    powerMonitor,
    safeStorage,
    session as sessions,
    shell,
    type Tray
} from "electron";
import { join } from "node:path";
import { createLogger } from "./logger.js";
import { watchRenderer } from "./renderer-log.js";
import { trustSystemCertificates } from "./system-ca.js";
import { verifiedConnector } from "./tls/verify.js";
import { Agent, setGlobalDispatcher } from "undici";
import { nativeContract } from "./shell-source.js";
import {
    configure,
    core,
    nudge,
    offline,
    outboxCommand,
    refreshShellBehindTheWindow,
    setMetered,
    startCore,
    stopCore,
    stopCoreNow,
    survival
} from "./core.js";
import { Updater } from "./updater.js";
import { activationId, appUserModelId, NativeNotifications, toastActivatorClsid } from "./notifications.js";
import { Downloads, extensionOf, type DownloadCommand } from "./downloads.js";
import { createWindow, preloadPath } from "./window.js";
import { createTray, trayIconPath } from "./tray.js";
import type { WindowBounds } from "./session.js";
import { systemClock } from "./clock.js";
import { watchNetworkCost } from "./network-cost.js";
import { showSplash, type Splash } from "./splash.js";
import type { NativeNotificationRequest } from "./notifications.js";

/**
 * The desktop app (ADR 0002).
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
// (tls/verify.ts). HTTP/1.1 as before undici 8, which offers h2 by default: what the instance's
// ingress does with an h2 connection from this process has not been tried, and the shell's own
// requests through the local origin are HTTP/1.1 either way.
setGlobalDispatcher(new Agent({ allowH2: false, connect: verifiedConnector() }));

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
let updater: Updater | undefined;
let notifications: NativeNotifications | undefined;
let downloads: Downloads | undefined;
/** The logo on screen until the first window has painted (`splash.ts`). */
let splash: Splash | undefined;
/** Set by the first `will-quit`, so the teardown below runs once rather than once per pass. */
let shuttingDown = false;
/** Whether a window asked for during that teardown has already arranged a fresh start. */
let relaunching = false;
/**
 * Whether an installer is waiting for this process to go (ADR 0101).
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
 * opening the copy, the window's first paint, the socket's welcome — and a log
 * with wall-clock timestamps alone makes whoever reads it do the subtraction per line. So the lines
 * that bracket each step carry the number.
 */
function sinceLaunch(): number {
    return Math.round(process.uptime() * 1000);
}

/**
 * The launch, once Electron is ready: the splash, the core, the updater, notifications and
 * downloads, the handlers and the tray, and then the first window — in that order, because each
 * of the later steps reads something an earlier one made.
 */
async function start(): Promise<void> {
    log.info({ sinceLaunchMs: sinceLaunch() }, "the app is ready; starting");
    // First, before anything that can take time: until the window paints, this is all there is.
    splash = showSplash();
    // The session, the shell source, the origin and the copy (`core.ts`).
    await startElectronCore();

    updater = new Updater({
        session: core.session!,
        origin: core.origin!,
        log,
        onChange: (state) => broadcast("note:update-changed", state)
    });
    updater.start();

    startNotifications();
    startDownloads();

    watchPower();
    // Whether background copying is on a connection somebody pays for by the byte (ADR 0211).
    watchNetworkCost(setMetered, log);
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
     * **The check runs behind the window** (ADR 0002).
     *
     * It was awaited before the window, so that the first paint was the newest shell rather than the
     * previous one replaced a second later. What that costs against a server that is merely slow is up
     * to four seconds of nothing on screen before the app starts — and another four when the build has
     * moved — in front of an application whose whole claim is that it is holding everything already.
     *
     * So the window opens on what this machine has, and a shell that has really moved is a reload a
     * moment later. The common launch — the server serving the build the cache was filled from —
     * costs one request that nobody is waiting on and reloads nothing.
     */
    refreshShellBehindTheWindow();
}

/** {@link startCore}, given what Electron provides: the paths, `safeStorage`, the dialogs and the windows. */
async function startElectronCore(): Promise<void> {
    await startCore({
        userData: app.getPath("userData"),
        isPackaged: app.isPackaged,
        // Packaged, the shell sits beside the compiled main process inside the asar; in development
        // it is the client's `dist`, which `npm run desktop:dev` has just built.
        bundledShell: app.isPackaged
            ? join(process.resourcesPath, "shell")
            : join(import.meta.dirname, "..", "..", "client", "dist"),
        box: safeStorage,
        log,
        broadcast,
        confirmServerChange: (from, to, asking) =>
            confirmServerChange(from, to, asking instanceof BrowserWindow ? asking : undefined),
        chooseDirectory: async (purpose) => {
            const chosen = await dialog.showOpenDialog(
                purpose === "snapshot"
                    ? {
                          title: "Where should the snapshot go?",
                          properties: ["openDirectory", "createDirectory"],
                          buttonLabel: "Write it here"
                      }
                    : {
                          title: "Which snapshot should be restored?",
                          properties: ["openDirectory"],
                          buttonLabel: "Restore this"
                      }
            );
            return chosen.canceled ? undefined : chosen.filePaths[0];
        },
        // The window is showing the setup page; the shell is a navigation away, on the same origin. So
        // is every other window still on it — one opened before the question was answered is asking
        // a question that no longer exists.
        showShell: async (shell, asking) => {
            await Promise.all(
                [...windows]
                    .filter((window) => !window.isDestroyed())
                    .filter((window) => window === asking || onSetupPage(window))
                    .map((window) => window.loadURL(shell))
            );
        },
        reloadShell: reloadTheShell
    });
}

/** The native notifications, under this app's own identity, and the Windows activation handler. */
function startNotifications(): void {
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
        onActivate: activateInShell
    });
    // Every click on Windows, whether or not its toast is still an object here (ADR 0210). Registered
    // once the handler has somewhere to go; a click that started the app is replayed to it.
    if (process.platform === "win32") {
        Notification.handleActivation((details) => {
            log.info({ type: details.type }, "a notification was activated");
            notifications?.activated(activationId(details.arguments ?? ""));
        });
    }
}

/** The download list, and the one listener that feeds every window's downloads into it. */
function startDownloads(): void {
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
}

/**
 * Puts every window that is showing the shell back on it, for a shell that changed under them.
 *
 * Only the shell: a window on the first-run page is asking a question the answer to which is what
 * would reload it, and `changeServer` has its own handling for those.
 */
function reloadTheShell(shell: string): void {
    for (const window of windows) {
        if (!window.isDestroyed() && !onSetupPage(window)) {
            log.info("the server is serving a different shell; reloading the window onto it");
            void window.loadURL(shell);
        }
    }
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
    const running = core.running;
    const session = core.session;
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
    // The rest of the launch — everything between this window's first paint and something in it —
    // is the renderer's, and this is how it reaches the log (`renderer-log.ts`).
    watchRenderer(window, log, sinceLaunch);
    if (windows.size === 1) {
        window.once("ready-to-show", () => {
            log.info({ sinceLaunchMs: sinceLaunch() }, "the window has painted");
            splash?.close();
            splash = undefined;
        });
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

/**
 * A clicked notification, for the shell to open (ADR 0210).
 *
 * Handed over only to a shell that has said it is listening: a click that started the app, or that
 * came while the window was loading or on the sign-in page, would otherwise be sent to a page with
 * nobody subscribed and lost — the window came forward and nothing opened. Held instead, newest
 * wins, and taken by the next shell that subscribes (`note:notification-subscribe`).
 */
let pendingActivation: string | undefined;
/** The web contents whose shell is listening for clicks right now. */
const listening = new Set<number>();

function activateInShell(id: string): void {
    const window = primaryWindow();
    // The main frame only: a frame inside the page loading — a mail, a plugin view — is not the shell
    // going away, and waiting on it parked the click for a subscription that would never come.
    if (window && listening.has(window.webContents.id) && !window.webContents.isLoadingMainFrame()) {
        window.webContents.send("note:notification-activated", id);
        return;
    }
    pendingActivation = id;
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

/**
 * The main process's half of the bridge (`preload.cjs`), registered once at start. Grouped by what
 * the handlers answer for, in the order they have always been registered.
 */
function registerHandlers(): void {
    registerCopyHandlers();
    registerAppHandlers();
    registerNotificationHandlers();
    registerShellHandlers();
}

/** The clock, and the first-run question, the copy, the outbox and the offline settings (`core.ts`). */
function registerCopyHandlers(): void {
    // Synchronous, and the only handler that is: the preload reads it while the window loads, so the
    // shell can format its very first date in this machine's clock (`clock.ts`).
    ipcMain.on("note:clock", (event) => {
        event.returnValue = systemClock();
    });

    // The copy and the first-run question are the core's (`core.ts`); the window that asked
    // is passed through so a dialog sits on the page it is about.
    ipcMain.handle("note:configure", (event, value: unknown) =>
        configure(value, BrowserWindow.fromWebContents(event.sender) ?? undefined)
    );
    ipcMain.handle("note:survival", (_event, command: unknown) => survival(command));
    ipcMain.handle("note:outbox", (_event, command: unknown) => outboxCommand(command));
    ipcMain.handle("note:offline", (_event, next: unknown) => offline(next));
}

/** The updater, quitting, what this app is, whether it is connected, and the title bar's colours. */
function registerAppHandlers(): void {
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
     * quit (ADR 0101), exactly as it does on the tray's.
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
        server: core.session?.serverUrl() ?? null,
        outdated: core.shellSource?.outdated ?? null,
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
    ipcMain.handle("note:server", () => core.serverOnline);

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
}

/** Notifications through the operating system, and the clicks on them (ADR 0053, 0210). */
function registerNotificationHandlers(): void {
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
    /** A shell starts listening for clicks, and takes the one that came before it could (ADR 0210). */
    ipcMain.handle("note:notification-subscribe", (event) => {
        const contents = event.sender;
        if (!listening.has(contents.id)) {
            listening.add(contents.id);
            /*
             * **A new document in the main frame is a new shell that has not subscribed yet** — and
             * nothing else is.
             *
             * This was `did-start-loading`, which Electron fires for the whole page: any frame
             * starting to load, the mail reader's frame and every plugin view that draws in one
             * included. So the first mail opened unsubscribed the shell for the rest of the session,
             * and from then on a click on a notification brought the window forward and parked the
             * id for a subscription that never came — "clicking a notification only opens Note".
             */
            const navigated = (details: { isMainFrame: boolean; isSameDocument: boolean }): void => {
                if (details.isMainFrame && !details.isSameDocument) {
                    forget();
                }
            };
            const forget = (): void => {
                listening.delete(contents.id);
                contents.off("did-start-navigation", navigated);
            };
            contents.on("did-start-navigation", navigated);
            contents.once("destroyed", forget);
        }
        const pending = pendingActivation;
        pendingActivation = undefined;
        return pending ?? null;
    });
    ipcMain.on("note:notification-unsubscribe", (event) => {
        listening.delete(event.sender.id);
    });

    /** Read or dismissed, here or on another device: its toast comes down (ADR 0210). */
    ipcMain.handle("note:notify-close", (_event, value: unknown) => {
        const ids = Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : null;
        notifications?.retract(ids);
    });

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
}

/** The download list (ADR 0194), and where the window controls sit over the shell. */
function registerShellHandlers(): void {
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
    powerMonitor.on("resume", nudge);
    powerMonitor.on("unlock-screen", nudge);
    // The machine is shutting down (Linux, macOS): a quit, started now, so that `will-quit` closes the
    // copy while there is still time — rather than the system's signal ending a process that never began.
    powerMonitor.on("shutdown", () => {
        quitting = true;
        app.quit();
    });
}

/**
 * Windows ending the session — a shutdown, a restart, a log-off — **which is not a quit** (ADR 0041).
 *
 * Electron emits neither `before-quit` nor `will-quit` for it, and Windows ends the process once
 * `session-end` has been handled. So the teardown on `will-quit` never ran at a shutdown, the database
 * was never closed, and the first launch of every day replayed its log: 8.8, 7.5 and 10.2 s of it in
 * the one log we have, each after a night with no "quitting" line in it.
 *
 * Nothing here can be awaited, so it is not: the copy is closed synchronously, and this thread then
 * **blocks** until the database's thread says it has closed too — which is possible only because that
 * thread is not this one. Three seconds, inside the five or so Windows gives a process that is still
 * answering before it ends it anyway. Once per session, whichever window hears it first.
 */
const sessionEndBudgetMs = 3_000;

app.on("browser-window-created", (_event, window) => {
    window.on("session-end", (event) => {
        quitting = true;
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        downloads?.flush();
        updater?.stop();
        const started = Date.now();
        const closed = stopCoreNow(sessionEndBudgetMs);
        log.info(
            { closed, ms: Date.now() - started, reasons: event.reasons },
            "the session is ending; closed the local copy"
        );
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
    downloads?.flush();
    updater?.stop();

    /**
     * The copy, and with it the last checkpoint — the one thing here that cannot finish synchronously.
     *
     * The quit is held for it — otherwise every session ends by throwing away whatever arrived since
     * the last timer, and the index would be a little behind the copy on every launch. Held for at
     * most a few seconds: this is a cache, and a cache is never worth a window that will not close.
     */
    const closing = stopCore();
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
     * `exit` still emits `quit`, which is what installs a downloaded update (ADR 0101).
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

if (singleInstance) {
    if (process.platform === "win32") {
        // Before ready, so it is the one registered for this run (ADR 0210). Left to Electron it is a
        // new random one per launch, and a toast from the last run, clicked in Action Center, names
        // a COM class nobody serves any more: Windows starts a second copy, which quits.
        try {
            app.setToastActivatorCLSID(toastActivatorClsid);
        } catch (error) {
            log.warn({ err: error }, "could not set the toast activator");
        }
    }
    app.whenReady().then(start, (error: unknown) => {
        log.error({ err: error }, "the desktop app could not start");
        app.quit();
    });
}
