// The bridge between the shell and the desktop app.
//
// **A hand-written CommonJS file, on purpose**, and the only one in this package. A preload runs in
// the renderer's process with `sandbox: true`, which is what keeps the page — where plugin code runs
// (D4) — inside the operating system's sandbox. A sandboxed preload cannot be an ES module and
// cannot `require` anything but `electron`, so there is nothing for the TypeScript build to do here
// beyond making the file longer. The same reasoning, and the same trade, as `packages/client/public/sw.js`.
//
// What is exposed is small on purpose. Everything the shell already does — every API call, every
// socket — goes through the loopback origin as ordinary HTTP, exactly as it does in a browser. This
// is only for what a page genuinely cannot express: which window it is in, and what the desktop app
// is holding on its behalf.
//
// `contextBridge` copies across a boundary: what arrives in the page is a frozen plain object, not a
// reference into this world.

const { contextBridge, ipcRenderer } = require("electron");

/**
 * Raised in step with `nativeContract` in `src/shell-source.ts`. A shell compares against it.
 *
 * 3 is the 1.0.0 floor (ADR 0130): every 0.x app declared 2 or less, so a 1.0.0 shell asking for 3
 * is refused by all of them and they keep running the build they shipped with.
 *
 * 4 adds `notify` and `onNotificationActivated`. The shell still asks for 3 and feature-detects
 * these two, on purpose: raising the floor would refuse this shell to every 1.0.x app installed
 * today, and what those apps lose by not having them is a toast, not a working product.
 */
const contract = 5;

contextBridge.exposeInMainWorld("note", {
    /** Present only in the desktop app; a shell feature-detects on this and nothing else. */
    desktop: true,
    contract,
    platform: process.platform,

    /**
     * How the operating system writes a time: `{ locale, hourCycle? }` (`src/clock.ts`).
     *
     * A value rather than a method, and read synchronously while the window loads, because the shell
     * has to apply it before it formats its first date — an answer that arrived a frame later would
     * leave every time drawn in that frame in the wrong clock. Contract 5.
     */
    clock: (() => {
        try {
            return ipcRenderer.sendSync("note:clock");
        } catch {
            return undefined;
        }
    })(),

    /** First run: point the app at a server. Resolves `{ ok }` or `{ ok: false, message }`. */
    configure: (url) => ipcRenderer.invoke("note:configure", url),

    /**
     * Reads or changes how much of the instance this machine keeps (ADR 0041).
     *
     * Called with nothing it reports the setting and what it has cost so far; called with one it
     * applies it, evicts whatever no longer fits, and reports the result.
     */
    offline: (policy) => ipcRenderer.invoke("note:offline", policy),

    /**
     * What is waiting to be sent, and what to do about it (ADR 0043).
     *
     * Called with nothing it lists the queue; with `{action:"send"}` it tries now; with
     * `{action:"retry"|"discard", id}` it acts on one item.
     */
    outbox: (command) => ipcRenderer.invoke("note:outbox", command),

    /** Runs `listener` whenever the queue changes underneath the window. Returns an unsubscribe. */
    onOutboxChanged: (listener) => {
        const wrapped = () => listener();
        ipcRenderer.on("note:outbox-changed", wrapped);
        return () => ipcRenderer.off("note:outbox-changed", wrapped);
    },

    /**
     * Writing the copy out, checking it, and restoring it into a fresh installation (ADR 0045).
     *
     * `{action:"snapshot"}` and `{action:"restore", rootId}` ask the operating system for a directory
     * — the page never names a path, because a page that could name one could write anywhere this
     * process can. `{action:"check"}` reads everything back and reports what it could not.
     */
    survival: (command) => ipcRenderer.invoke("note:survival", command),

    /**
     * The VPN, where the server is inside a university network (ADR 0048).
     *
     * Called with nothing it reports the settings and what the tunnel is doing; called with some it
     * saves those and applies them. The password goes in and never comes back: `credentialled` says
     * whether one is held, and `{password: null}` forgets it.
     */
    vpn: (settings) => ipcRenderer.invoke("note:vpn", settings),

    /** Runs `listener` whenever the tunnel's state changes. Returns an unsubscribe. */
    onVpnChanged: (listener) => {
        const wrapped = () => listener();
        ipcRenderer.on("note:vpn-changed", wrapped);
        return () => ipcRenderer.off("note:vpn-changed", wrapped);
    },

    /**
     * Says something through the operating system's notifications (ADR 0151).
     *
     * The page decides whether anything should be said — it holds the row and knows whether somebody
     * is already looking at the centre — and this is the hop it cannot make itself: a toast that
     * survives the window being behind another application, and a click that raises it again.
     *
     * Resolves `{shown: true}` or `{shown: false, reason}`, where `unsupported` is a machine with no
     * notification service rather than a failure.
     */
    notify: (notification) => ipcRenderer.invoke("note:notify", notification),

    /**
     * Runs `listener` with the id of a notification whose toast was clicked. Returns an unsubscribe.
     *
     * The window has already been raised by the time this arrives: a click on a toast is a request to
     * look at something, and the shell cannot raise itself.
     */
    onNotificationActivated: (listener) => {
        const wrapped = (_event, id) => listener(String(id ?? ""));
        ipcRenderer.on("note:notification-activated", wrapped);
        // Says it is listening, and is handed a click that came before it was (ADR 0214): the one
        // that started the app, or one made while this window was loading.
        void ipcRenderer
            .invoke("note:notification-subscribe")
            .then((pending) => {
                if (typeof pending === "string") {
                    listener(pending);
                }
            })
            .catch(() => {});
        return () => {
            ipcRenderer.off("note:notification-activated", wrapped);
            ipcRenderer.send("note:notification-unsubscribe");
        };
    },

    /**
     * Takes toasts back by id, or every one for `null`: read or dismissed, here or on another device
     * (ADR 0214). Feature-detected by the shell.
     */
    closeNotifications: (ids) => ipcRenderer.invoke("note:notify-close", Array.isArray(ids) ? ids : null),

    /**
     * What this app has downloaded, and what to do about one (ADR 0194).
     *
     * Called with nothing it lists them, newest first; with `{action:"open"|"reveal"|"cancel"|"clear",
     * id}` it acts on one, and with `{action:"clearAll"}` it forgets everything finished. Each answers
     * the list as it is afterwards. A row carries a file name and never a path. Not a contract raise:
     * the shell feature-detects it, and an app without it simply has no downloads button.
     */
    downloads: (command) => ipcRenderer.invoke("note:downloads", command),

    /** Runs `listener` with the whole list whenever it changes. Returns an unsubscribe. */
    onDownloadsChanged: (listener) => {
        const wrapped = (_event, entries) => listener(Array.isArray(entries) ? entries : []);
        ipcRenderer.on("note:downloads-changed", wrapped);
        return () => ipcRenderer.off("note:downloads-changed", wrapped);
    },

    /** Runs `listener` with the id of a download this window just started. Returns an unsubscribe. */
    onDownloadStarted: (listener) => {
        const wrapped = (_event, id) => listener(String(id ?? ""));
        ipcRenderer.on("note:download-started", wrapped);
        return () => ipcRenderer.off("note:download-started", wrapped);
    },

    /** What the app knows about itself — versions, the server it talks to, whether it is outdated. */
    info: () => ipcRenderer.invoke("note:info"),

    /**
     * Whether this app currently has a socket to the server (ADR 0042), and a subscription to that.
     *
     * The window's own socket ends in the main process and stays open through anything, so without
     * this the shell has no way to know that sync, presence and the agent have stopped — which is
     * exactly the state a person calls "it says it is connected and nothing works".
     */
    server: () => ipcRenderer.invoke("note:server"),
    onServerChanged: (listener) => {
        const wrapped = (_event, online) => listener(Boolean(online));
        ipcRenderer.on("note:server-changed", wrapped);
        return () => ipcRenderer.off("note:server-changed", wrapped);
    },

    update: (command) => ipcRenderer.invoke("note:update", command),

    /**
     * Quits the application — every window, the background process and the tray icon — as the tray's
     * "Quit Note" does. Closing a window only hides it. Not a contract raise: the shell feature-detects
     * it and says where to quit from on an app that predates it.
     */
    quit: () => ipcRenderer.send("note:quit"),

    /** Runs `listener` whenever the update state changes. Returns an unsubscribe. */
    onUpdateChanged: (listener) => {
        const wrapped = (_event, state) => listener(state);
        ipcRenderer.on("note:update-changed", wrapped);
        return () => ipcRenderer.off("note:update-changed", wrapped);
    },

    /**
     * Tells the app which theme the shell is in, so the platform draws its buttons to match.
     *
     * The buttons are the operating system's, painted over the page, and the page is the only thing
     * that knows whether it is dark right now. Without this a dark shell gets dark glyphs on a dark
     * strip, which is not a subtle problem.
     */
    setTheme: (dark) => ipcRenderer.send("note:theme", Boolean(dark)),

    /**
     * The window controls' rectangle, for the tab strip to keep clear.
     *
     * `navigator.windowControlsOverlay` is the browser's own answer and is what the shell should
     * prefer; this exists for the platforms where the overlay API is not implemented but the window
     * is still frameless, so that "how much space is spoken for" has one shape everywhere.
     */
    controlsRect: () => ipcRenderer.invoke("note:controls-rect")
});
