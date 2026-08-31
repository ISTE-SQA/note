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

/** Raised in step with `nativeContract` in `src/shell-source.ts`. A shell compares against it. */
const contract = 2;

contextBridge.exposeInMainWorld("note", {
    /** Present only in the desktop app; a shell feature-detects on this and nothing else. */
    desktop: true,
    contract,
    platform: process.platform,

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

    /** What the app knows about itself — versions, the server it talks to, whether it is outdated. */
    info: () => ipcRenderer.invoke("note:info"),

    /**
     * Everything this app believes about the server, plus the last of its log.
     *
     * Optional for ever, like every other field here: a shell newer than the app it is running in
     * must render its absence as *this app cannot say*, never as an empty report.
     */
    diagnostics: () => ipcRenderer.invoke("note:diagnostics"),

    /**
     * Whether this app currently has a socket to the server (ADR 0042), and a subscription to that.
     *
     * The window's own socket ends in the main process and stays open through anything, so without
     * this the shell has no way to know that sync, presence and the agent have stopped — which is
     * exactly the state a person calls "it says it is connected and nothing works".
     */
    server: () => ipcRenderer.invoke("note:server"),

    /**
     * Reads or sets what the app's *file* log keeps. Pass nothing to read.
     *
     * The in-memory ring the diagnostics report carries always holds everything; this is about the
     * file somebody sends when the ring does not reach far enough back.
     */
    log: (level) => ipcRenderer.invoke("note:log", level),

    /**
     * Puts a line from the window into the application's log.
     *
     * **So that one file has both halves.** What the window believed and what the app was doing are
     * two halves of every fault in this area, and they lived in two places — one of them a browser
     * console nobody has open on the machine where it happens. Interleaved by the same clock, in the
     * file somebody is already being asked for, they answer questions that neither could alone.
     */
    record: (line) => ipcRenderer.send("note:record", line),
    onServerChanged: (listener) => {
        const wrapped = (_event, online) => listener(Boolean(online));
        ipcRenderer.on("note:server-changed", wrapped);
        return () => ipcRenderer.off("note:server-changed", wrapped);
    },

    /**
     * Updating the native half from the instance's own releases (ADR 0101).
     *
     * Called with nothing it reports where the update stands; `{action:"check"}` asks the instance,
     * `{action:"download"}` fetches what a check found, and `{action:"install"}` quits and installs
     * it. Every one of them answers with the whole state, so the panel draws what it is told rather
     * than tracking a sequence it may have been closed for.
     */
    update: (command) => ipcRenderer.invoke("note:update", command),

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
