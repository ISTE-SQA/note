import type { ReleasePlatform } from "@note/protocol";
import { app } from "electron";
import type { AppUpdater } from "electron-updater";
import type { Logger } from "./logger.js";
import { canBeReplaced } from "./mac-signature.js";
import type { LocalOrigin } from "./origin.js";
import type { Session } from "./session.js";

/**
 * Keeping the native half up to date (ADR 0101).
 *
 * The shell already upgrades itself: the app fetches it from whichever server it is pointed at and
 * caches it (ADR 0002), so a deploy reaches every desktop client with nobody reinstalling anything.
 * What that cannot carry is this process — a new preload method, a raised `nativeContract`, a
 * Chromium security release. Those need a new installer, and the shell's own contract check is the
 * thing that notices: a client too old for the server's shell falls back to its bundled copy and
 * says so, which is a correct failure and a miserable one to sit in.
 *
 * So the installer comes from the same place the shell does.
 *
 * **Why electron-updater rather than downloading it ourselves.** The download is the easy half. What
 * follows it is per-platform and unpleasant: NSIS wants the installer spawned with the right flags
 * and the app gone before it runs, an AppImage has to replace the file it is currently executing,
 * and macOS needs the bundle swapped and re-signed atomically. Hand-rolling that is how an updater
 * ends up bricking an installation on a platform nobody tested. This is the library electron-builder
 * writes its metadata for, and the metadata is already being produced by our own build.
 *
 * **The feed is a runtime value, not a build one.** Every other electron app knows at build time
 * where its updates live. This one cannot: the app is pointed at an instance on its first run, and
 * *that* instance is the one whose releases it should take. So `electron-builder.yml` carries a
 * placeholder provider — only so the channel files are emitted — and the real URL is set here.
 *
 * **And it is silent (ADR 0101).** The first version of this made a download a button and an install
 * another one, on the reasoning that a download is somebody's bandwidth. On Windows the second button
 * then spawned the NSIS installer with its window up, so keeping up to date meant clicking Download,
 * clicking Restart and install, and then clicking through a setup wizard for software already
 * installed. Nobody wants a setup wizard for an app they are already running. So: it downloads when it
 * finds something, and installs on the way out, with `/S` — a person closes Note and the next launch
 * is the new version. See {@link Updater.ready} for the two flags that is, and ADR 0101 for why the
 * bandwidth argument does not survive contact with an internal tool on a LAN.
 */

/** What this build is, in electron-builder's vocabulary, which is what the feed is keyed by. */
export function currentPlatform(): ReleasePlatform | undefined {
    if (process.platform === "win32" && process.arch === "x64") {
        return "win-x64";
    }
    if (process.platform === "linux" && process.arch === "x64") {
        return "linux-x64";
    }
    if (process.platform === "darwin") {
        return process.arch === "arm64" ? "mac-arm64" : "mac-x64";
    }
    return undefined;
}

export type UpdateState =
    | { state: "idle" }
    | { state: "unsupported"; reason: string }
    | { state: "checking" }
    | { state: "current" }
    | { state: "available"; version: string }
    | { state: "downloading"; version: string; percent: number }
    | { state: "ready"; version: string }
    | { state: "failed"; message: string };

/**
 * When it looks.
 *
 * The first look is a delay rather than a launch-time call because the check needs the window's
 * bearer, and at launch the window has not made a request yet ({@link LocalOrigin.lastBearer}).
 * `retry` is for exactly that case and for a first run with no server configured: both are states
 * that end on their own, so asking again shortly is the whole of the handling.
 *
 * `period` is six hours rather than a day because the install happens on quit. A day means a release
 * published this morning reaches somebody who restarts every evening two days later; six hours means
 * a copy left open through a working day has it downloaded before they close it.
 */
const firstCheck = 45_000;
const retry = 30_000;
const period = 6 * 60 * 60 * 1000;

export interface UpdaterOptions {
    session: Session;
    origin: LocalOrigin;
    log: Logger;
    onChange: (state: UpdateState) => void;
}

/**
 * The native half's updater (ADR 0101): checks the configured server's feed, downloads on request
 * and installs on the way out, and reports every change as a whole {@link UpdateState}.
 */
export class Updater {
    private state: UpdateState = { state: "idle" };
    private updater: AppUpdater | undefined;
    private timer: NodeJS.Timeout | undefined;
    /** Set by {@link check} when it refused for a reason that ends by itself. */
    private soon = false;

    constructor(private readonly options: UpdaterOptions) {}

    current(): UpdateState {
        return this.state;
    }

    version(): string {
        return app.getVersion();
    }

    /**
     * Starts looking, and keeps looking. Nothing else has to be called for a copy to update itself.
     *
     * One rescheduling timeout rather than an interval, so the gap can be the short one while it is
     * still waiting for a credential and the long one once it has had one — see the constants above.
     */
    start(): void {
        if (!currentPlatform()) {
            this.set({ state: "unsupported", reason: `${process.platform}-${process.arch} has no releases` });
            return;
        }
        this.schedule(firstCheck);
    }

    stop(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
    }

    private schedule(delay: number): void {
        if (this.timer) {
            clearTimeout(this.timer);
        }
        this.timer = setTimeout(() => {
            void this.check().then(() => this.schedule(this.soon ? retry : period));
        }, delay);
        // The updater must never be the reason a process stays alive: `unref` on a timer that only
        // ever asks a question means quitting is quitting.
        this.timer.unref?.();
    }

    /** Asks the instance whether there is anything newer. Safe to call at any time. */
    async check(): Promise<UpdateState> {
        const platform = currentPlatform();
        const server = this.options.session.serverUrl();
        const bearer = this.options.origin.lastBearer();

        if (!platform) {
            return this.set({ state: "unsupported", reason: `${process.platform}-${process.arch} has no releases` });
        }
        // Both of these end on their own — a first run reaches the setup page, and a window signs
        // in — so they are a reason to ask again shortly rather than to wait out the long period.
        this.soon = false;
        if (!server) {
            this.soon = true;
            return this.set({ state: "unsupported", reason: "No server is configured yet" });
        }
        // Asked before the bearer, and that order is the whole fix. A copy that started offline has
        // never recorded one — an offline session token is deliberately not kept as the bearer
        // (`origin.ts`) — so "no bearer" and "no network" look identical from here, and the app chose
        // the wrong one of the two: it told somebody sitting in their own signed-in workspace to sign
        // in. The proxy knows which it is, because it is the thing that tried.
        if (this.options.origin.seemsOffline()) {
            this.soon = true;
            return this.set({
                state: "unsupported",
                reason: "Offline — updates resume when this server can be reached"
            });
        }
        if (!bearer) {
            this.soon = true;
            return this.set({ state: "unsupported", reason: "Sign in first — the release feed needs a session" });
        }
        // In development the app runs from a checkout, where there is no packaged version to compare
        // against and electron-updater refuses outright. Saying so beats a stack trace in the log.
        if (!app.isPackaged) {
            return this.set({ state: "unsupported", reason: "Updates only apply to an installed copy" });
        }
        if (!(await canBeReplaced())) {
            return this.set({
                state: "unsupported",
                reason: "This copy is not signed, so macOS will not let it update itself. Install new versions by hand."
            });
        }

        try {
            const updater = await this.ready();
            updater.setFeedURL({
                provider: "generic",
                url: new URL(`/api/desktop/updates/${platform}/`, server).toString()
            });
            updater.requestHeaders = { authorization: `Bearer ${bearer}` };
            this.set({ state: "checking" });
            await updater.checkForUpdates();
        } catch (error) {
            this.fail(error, "could not check for a desktop update");
        }
        return this.state;
    }

    /**
     * Downloads what the last check found.
     *
     * Ordinarily nobody calls this: `autoDownload` is on, so a check that finds something has already
     * started. It stays because the bridge action exists and because a download that failed — a
     * dropped VPN mid-transfer — should have something to press other than "wait six hours".
     */
    async download(): Promise<UpdateState> {
        if (this.state.state !== "available") {
            return this.state;
        }
        try {
            const updater = await this.ready();
            await updater.downloadUpdate();
        } catch (error) {
            this.fail(error, "could not download the desktop update");
        }
        return this.state;
    }

    /**
     * Installs now rather than on the way out, and comes back up on the new version.
     *
     * The two arguments are the whole difference between this and what the app used to do.
     * `isSilent` puts `/S` on the NSIS command line, so the installer does its work with no window;
     * without it a person who asked to restart got a setup wizard for software they already had.
     * `isForceRunAfter` is what makes it a restart rather than a quit — the installed app relaunches
     * itself, which is the only reason to press this instead of just closing the window.
     *
     * Safe at any time: it is the last thing this process does, so anything unsaved is already
     * saved — the outbox is on disk and the CRDT documents are checkpointed on the way out.
     */
    install(): void {
        if (this.state.state !== "ready" || !this.updater) {
            return;
        }
        this.updater.quitAndInstall(true, true);
    }

    /**
     * electron-updater, imported the first time it is wanted.
     *
     * A dynamic import because the module reads `app.getVersion()` and the packaged `app-update.yml`
     * at load, which in a checkout is a warning nobody needs on every launch of the dev app.
     *
     * **And read off the namespace defensively, which is not superstition.** electron-updater is
     * CommonJS and publishes `autoUpdater` as a lazy getter — `Object.defineProperty(exports, ...)`,
     * so which of the four platform updaters gets constructed is decided when it is first read.
     * Node's named-export detection sees through that; the loader in the packaged app did not, and
     * `const { autoUpdater } = await import(...)` came back `undefined`. The first line after it then
     * threw `Cannot set properties of undefined (setting 'autoDownload')`, which is what Settings →
     * Desktop app displayed to anybody who pressed Check for updates. Nothing in a checkout can
     * reproduce it: {@link check} returns before this is reached unless `app.isPackaged`.
     */
    private async ready(): Promise<AppUpdater> {
        if (this.updater) {
            return this.updater;
        }
        const module = await import("electron-updater");
        const autoUpdater =
            module.autoUpdater ?? (module as { default?: { autoUpdater?: AppUpdater } }).default?.autoUpdater;
        if (!autoUpdater) {
            throw new Error(
                `electron-updater exported no autoUpdater (keys: ${Object.keys(module).join(", ") || "none"})`
            );
        }
        // The two flags that make an update something nobody has to do (ADR 0101).
        //
        // `autoDownload`: a check that finds a release fetches it there and then. `autoInstallOnAppQuit`:
        // electron-updater registers a quit handler that runs the installer with `/S`, silently, as
        // this process exits — so the next launch is the new version and there was never a window.
        // Both were off, and every step between "there is an update" and "it is installed" was a
        // button somebody had to find in a settings dialog.
        autoUpdater.autoDownload = true;
        autoUpdater.autoInstallOnAppQuit = true;
        // Our NSIS target is a full installer, not a web one. Saying so skips a differential-download
        // path that does not apply and a warning the library logs on every download when it is unset.
        autoUpdater.disableWebInstaller = true;
        autoUpdater.logger = null;

        autoUpdater.on("update-available", (info) => this.set({ state: "available", version: info.version }));
        autoUpdater.on("update-not-available", () => this.set({ state: "current" }));
        autoUpdater.on("download-progress", (progress) => {
            const version = "version" in this.state ? this.state.version : this.version();
            this.set({ state: "downloading", version, percent: Math.round(progress.percent) });
        });
        autoUpdater.on("update-downloaded", (info) => this.set({ state: "ready", version: info.version }));
        autoUpdater.on("error", (error) => this.set({ state: "failed", message: messageOf(error) }));

        this.updater = autoUpdater;
        return autoUpdater;
    }

    /** Logs `error` as `what` went wrong, and moves to `failed` with its message for the settings panel. */
    private fail(error: unknown, what: string): void {
        this.options.log.warn({ err: error }, what);
        this.set({ state: "failed", message: messageOf(error) });
    }

    private set(state: UpdateState): UpdateState {
        this.state = state;
        this.options.onChange(state);
        return state;
    }
}

function messageOf(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    // electron-updater reports an HTTP failure with the whole response in it, which for a 404 is the
    // instance's JSON error and for a 401 is a wall of nothing. Neither belongs in a settings panel.
    if (/status code 404/i.test(message)) {
        return "This instance has no release for your platform yet";
    }
    if (/status code 401|403/i.test(message)) {
        return "The instance would not accept this session";
    }
    return message;
}
