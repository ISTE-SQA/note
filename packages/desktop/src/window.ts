import {
    app,
    BrowserWindow,
    Menu,
    screen,
    shell as electronShell,
    type BrowserWindowConstructorOptions
} from "electron";
import { join } from "node:path";
import { launchHeader } from "./origin.js";
import type { WindowBounds } from "./session.js";

/**
 * The schemes this app is willing to hand to the operating system.
 *
 * `openExternal` is the operating system's front door, and it opens onto more than a browser:
 * `file:` reaches a network share, `ms-msdt:` and `search-ms:` reach Windows itself, and every
 * installed application registers schemes of its own. The link arriving here is not always ours —
 * a mail is HTML somebody else wrote, and the mail view forces every link in one to open out
 * (security audit 2026-09-07, M5) — so what may be opened is a list rather than everything.
 *
 * It is the list `@note/editor-model` lets a document address, less `blob:`, which names memory in
 * the renderer that this process is not inside and could not read anyway.
 */
const openable = new Set(["http:", "https:", "mailto:", "tel:"]);

/** Hands a link to the operating system, if it is the kind of link we open at all. */
function openExternally(target: string): void {
    let scheme: string;
    try {
        scheme = new URL(target).protocol.toLowerCase();
    } catch {
        return;
    }
    if (openable.has(scheme)) {
        void electronShell.openExternal(target);
    }
}

/**
 * Whether `target` is a page of the app's own loopback origin, `origin` (the URL the window was
 * opened on): `http:`, host `127.0.0.1`, exactly the origin's port, and no user name or password.
 *
 * Parsed, never a prefix. `http://127.0.0.1:` admitted every other port on the machine — another
 * program's server, which the launch secret must never reach — and `http://127.0.0.1:1@evil.example/`,
 * which is a page on `evil.example` (security review 2026-12-14, L39; H2 on the phone).
 */
export function isOwnOrigin(target: string, origin: string): boolean {
    let url: URL;
    let own: URL;
    try {
        url = new URL(target);
        own = new URL(origin);
    } catch {
        return false;
    }
    return (
        url.protocol === "http:" &&
        url.hostname === "127.0.0.1" &&
        url.port !== "" &&
        url.port === own.port &&
        url.username === "" &&
        url.password === ""
    );
}

/**
 * The application window.
 *
 * ### No title bar, no menu bar
 *
 * Both are vertical space spent saying the product's own name back to the person using it. The shell
 * has had no title bar since Milestone 5 for exactly that reason (`ShellView.vue` says so), and the
 * desktop app is not the place to reintroduce one.
 *
 * So `titleBarStyle: "hidden"` with a **`titleBarOverlay`** on Windows: Chromium draws the real
 * minimise, maximise and close buttons in the top right corner, over the page. Real ones, not
 * drawn ones — which is what keeps Windows 11's snap-layouts flyout when the pointer rests on
 * maximise, something a hand-built button cannot have. The renderer reads the rectangle they occupy
 * from `navigator.windowControlsOverlay` and reserves it at the end of the rightmost tab strip.
 *
 * On macOS the traffic lights are on the *left*, in a row the shell gives them (`TitleRow.vue`), and the
 * same API reports them — but only because `titleBarOverlay` is set there too. Without it the page is
 * told there is no overlay, which reads as no buttons, and the shell draws underneath them. It also
 * says when they go away, which on a Mac is what full screen does.
 *
 * ### What the menu was for
 *
 * Removing it removes the accelerators it carried, which are not the shell's and never were: reload,
 * hard reload, zoom, full screen and the developer tools. They are re-registered directly on the
 * window, so nothing a person's hands already know stops working.
 */

export interface WindowOptions {
    url: string;
    /** The height of the strip of the shell the buttons are drawn in, not above. */
    titleBarHeight: number;
    secret: string;
    preload: string;
    development: boolean;
    /** Where the window was last, and where to put it back. See {@link WindowOptions.onBounds}. */
    bounds?: WindowBounds;
    /** Told whenever the window is moved, resized or maximised, so the next launch can restore it. */
    onBounds?: (bounds: WindowBounds) => void;
    /** Ctrl+M (⌘M on macOS) was pressed in this window, which asks for another one beside it. */
    onNewWindow?: (from: BrowserWindow) => void;
}

/**
 * The sessions the launch header has already been attached to.
 *
 * Every window shares the default session, and `onBeforeSendHeaders` holds one listener per session
 * rather than one per window — a second window registering it again would silently replace the
 * first's. Harmless while every window carries the same secret, and not something to rely on.
 */
const headed = new WeakSet<Electron.Session>();

/** The default, for a machine that has never run this before. */
const defaultBounds = { width: 1440, height: 900 };

/**
 * The remembered place, if it is still a place on this desktop.
 *
 * A saved position is only good while the display it was on exists. Unplug the second monitor and
 * `x: 2400` puts the window somewhere nobody can see it, and there is no way back that does not
 * involve knowing the file this was written to. So the rectangle has to *overlap* some display the
 * machine currently has; if it does not, the size is kept and the position is dropped, which lets
 * Electron centre it on the primary display.
 */
export function onScreen(bounds: WindowBounds | undefined): Partial<WindowBounds> {
    if (!bounds) {
        return defaultBounds;
    }
    const size = { width: Math.max(720, bounds.width), height: Math.max(480, bounds.height) };
    if (bounds.x === undefined || bounds.y === undefined) {
        return size;
    }
    const visible = screen.getAllDisplays().some((display) => {
        const area = display.workArea;
        return (
            bounds.x! < area.x + area.width &&
            bounds.x! + size.width > area.x &&
            bounds.y! < area.y + area.height &&
            bounds.y! + size.height > area.y
        );
    });
    return visible ? { ...size, x: bounds.x, y: bounds.y } : size;
}

/**
 * Makes one application window: no menu bar on Windows and Linux, a hidden title bar over which the
 * platform's own controls sit, the sandboxed preload, and the size and place `options` give it.
 */
export function createWindow(options: WindowOptions): BrowserWindow {
    // On Windows and Linux this removes the File/Edit/View bar entirely. macOS keeps one (`menu.ts`).
    if (process.platform !== "darwin") {
        Menu.setApplicationMenu(null);
    }

    const window = constructWindow(options);

    // Every request the page makes carries the launch secret, so the loopback origin can refuse
    // anything that is not this window — including a page in the user's browser that guessed the port.
    const shared = window.webContents.session;
    if (!headed.has(shared)) {
        headed.add(shared);
        // The filter is coarse on purpose; the port is checked on each request, so the secret never
        // goes to another program listening on loopback.
        shared.webRequest.onBeforeSendHeaders(
            { urls: ["http://127.0.0.1/*", "http://127.0.0.1:*/*"] },
            (details, callback) => {
                callback(
                    isOwnOrigin(details.url, options.url)
                        ? { requestHeaders: { ...details.requestHeaders, [launchHeader]: options.secret } }
                        : {}
                );
            }
        );
    }

    keepLinksOutside(window, options.url);

    registerAccelerators(window, options.development, options.onNewWindow);
    rememberBounds(window, options.onBounds);

    window.once("ready-to-show", () => window.show());
    if (options.bounds?.maximized) {
        window.maximize();
    }
    void window.loadURL(options.url);
    return window;
}

/** The platform's frameless window with the sandboxed preload, at the size and place `options` give it. */
function constructWindow(options: WindowOptions): BrowserWindow {
    const common: BrowserWindowConstructorOptions = {
        ...onScreen(options.bounds),
        minWidth: 720,
        minHeight: 480,
        // Painted before the first frame, so a cold start is not a white flash in a dark room.
        backgroundColor: "#09090b",
        show: false,
        webPreferences: {
            preload: options.preload,
            // The renderer runs plugin code. Isolation there is the CSP and the shadow roots;
            // this is the layer underneath it, and none of it is negotiable: no Node in the page, a
            // separate world for the preload's bridge, and the OS sandbox on.
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webviewTag: false,
            spellcheck: true,
            devTools: true
        }
    };

    return process.platform === "darwin"
        ? new BrowserWindow({
              ...common,
              titleBarStyle: "hiddenInset",
              trafficLightPosition: { x: 12, y: 7 },
              titleBarOverlay: { height: options.titleBarHeight }
          })
        : new BrowserWindow({
              ...common,
              titleBarStyle: "hidden",
              ...(drawsWindowControls() && {
                  titleBarOverlay: { color: "#00000000", symbolColor: "#a1a1aa", height: options.titleBarHeight }
              })
          });
}

/**
 * Whether the window-controls overlay is drawn: everywhere but Chromium's headless backend, which is
 * how `e2e-desktop` launches the app and never how a person does.
 *
 * There the overlay has no frame to draw its buttons into, and Electron crashes on it (45.2.3): a
 * `new BrowserWindow` with a `titleBarOverlay` under `--ozone-platform=headless` segfaults the main
 * process before the first frame, which is why every `test:desktop` spec failed at `firstWindow()` on
 * a box with no display. With no screen there are no buttons to press, so the window is built without
 * them, and `setTitleBarOverlay` (the shell's theme) is not called on it either.
 */
export function drawsWindowControls(): boolean {
    return !(process.platform === "linux" && app.commandLine.getSwitchValue("ozone-platform") === "headless");
}

/**
 * Keeps the window on `origin` ({@link isOwnOrigin}): a link the page opens, or navigates to,
 * anywhere else goes to the system browser instead, and a redirect anywhere else is refused.
 */
function keepLinksOutside(window: BrowserWindow, origin: string): void {
    // A link to somewhere else is somewhere else's business. Opening it in this window would replace
    // the application with a web page and leave no way back.
    window.webContents.setWindowOpenHandler(({ url }) => {
        openExternally(url);
        return { action: "deny" };
    });
    window.webContents.on("will-navigate", (event) => {
        if (!isOwnOrigin(event.url, origin)) {
            event.preventDefault();
            openExternally(event.url);
        }
    });
    // A redirect is the server's choice rather than a link anybody followed, so it is not opened
    // outside either; the navigation just stops. Subframes are the CSP's (`frame-src 'self'`).
    window.webContents.on("will-redirect", (event) => {
        if (event.isMainFrame && !isOwnOrigin(event.url, origin)) {
            event.preventDefault();
        }
    });
}

/**
 * Writes the window's place down as it changes.
 *
 * Debounced, because `resize` fires on every frame of a drag and each one would be a synchronous
 * write of the session file. And it reads `getNormalBounds()` rather than `getBounds()`: a maximised
 * window's bounds are the screen's, so saving those would mean un-maximising gave a window the size
 * of the display, with nothing to return to.
 */
function rememberBounds(window: BrowserWindow, onBounds: ((bounds: WindowBounds) => void) | undefined): void {
    if (!onBounds) {
        return;
    }
    let pending: ReturnType<typeof setTimeout> | undefined;
    const write = (): void => {
        clearTimeout(pending);
        pending = setTimeout(() => {
            if (window.isDestroyed()) {
                return;
            }
            const { x, y, width, height } = window.getNormalBounds();
            onBounds({ x, y, width, height, maximized: window.isMaximized() });
        }, 400);
        pending.unref?.();
    };
    window.on("resize", write);
    window.on("move", write);
    window.on("maximize", write);
    window.on("unmaximize", write);
    // The last word, and not debounced: a close that waited 400 ms would not be written at all.
    window.on("close", () => {
        clearTimeout(pending);
        if (!window.isDestroyed()) {
            const { x, y, width, height } = window.getNormalBounds();
            onBounds({ x, y, width, height, maximized: window.isMaximized() });
        }
    });
}

/** What the menu used to provide, put back where the menu was. */
function registerAccelerators(
    window: BrowserWindow,
    development: boolean,
    onNewWindow: ((from: BrowserWindow) => void) | undefined
): void {
    window.webContents.on("before-input-event", (event, input) => {
        if (input.type !== "keyDown") {
            return;
        }
        const modifier = process.platform === "darwin" ? input.meta : input.control;
        const key = input.key.toLowerCase();

        /*
         * Another window. Handled here, before the page, so it needs nothing on the bridge and works in
         * a shell of any age.
         *
         * On macOS this takes ⌘M away from Minimize, which is what it means everywhere else. That is the trade
         * the shortcut asks for; minimising is still the yellow traffic light and an entry in the Window
         * menu. The File menu names ⌘M too (`menu.ts`), and this does not open two windows: a
         * `preventDefault` in `before-input-event` suppresses menu accelerators as well as the page's keydown.
         */
        if (onNewWindow && modifier && !input.shift && !input.alt && key === "m") {
            event.preventDefault();
            if (!input.isAutoRepeat) {
                onNewWindow(window);
            }
            return;
        }

        if (key === "f5" || (modifier && key === "r")) {
            event.preventDefault();
            if (input.shift) {
                window.webContents.reloadIgnoringCache();
            } else {
                window.webContents.reload();
            }
            return;
        }
        if (key === "f11" || (process.platform === "darwin" && modifier && input.control && key === "f")) {
            event.preventDefault();
            window.setFullScreen(!window.isFullScreen());
            return;
        }
        if (key === "f12" || (modifier && input.shift && key === "i")) {
            if (development || key === "f12") {
                event.preventDefault();
                window.webContents.toggleDevTools();
            }
            return;
        }
        if (modifier) {
            zoom(event, window, key);
        }
    });
}

/** Zoom in, out or back to normal for a key pressed with the platform's modifier. */
function zoom(event: Electron.Event, window: BrowserWindow, key: string): void {
    // Zoom. `=` because that is the unshifted key people press for "+", and the numeric keypad
    // sends its own, so both are accepted.
    if (key === "=" || key === "+") {
        event.preventDefault();
        window.webContents.setZoomLevel(Math.min(window.webContents.getZoomLevel() + 0.5, 5));
    } else if (key === "-") {
        event.preventDefault();
        window.webContents.setZoomLevel(Math.max(window.webContents.getZoomLevel() - 0.5, -3));
    } else if (key === "0") {
        event.preventDefault();
        window.webContents.setZoomLevel(0);
    }
}

/** Where the preload lives, relative to the compiled main process. */
export function preloadPath(): string {
    return join(import.meta.dirname, "..", "preload.cjs");
}
