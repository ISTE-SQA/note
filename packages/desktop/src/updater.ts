import type { ReleasePlatform } from "@note/protocol";
import { app } from "electron";
import type { AppUpdater } from "electron-updater";
import type { Logger } from "./logger.js";
import type { LocalOrigin } from "./origin.js";
import type { Session } from "./session.js";

/**
 * Keeping the native half up to date (ADR 0101).
 *
 * The shell already upgrades itself: the app fetches it from whichever server it is pointed at and
 * caches it (ADR 0039), so a deploy reaches every desktop client with nobody reinstalling anything.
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

export interface UpdaterOptions {
    session: Session;
    origin: LocalOrigin;
    log: Logger;
    onChange: (state: UpdateState) => void;
}

export class Updater {
    private state: UpdateState = { state: "idle" };
    private updater: AppUpdater | undefined;
    private timer: NodeJS.Timeout | undefined;

    constructor(private readonly options: UpdaterOptions) {}

    current(): UpdateState {
        return this.state;
    }

    version(): string {
        return app.getVersion();
    }

    /**
     * Starts checking: once a few minutes after launch, and daily after that.
     *
     * Not at the very first moment, because at that point the window has not made a request yet and
     * there is therefore no bearer to check with — see {@link LocalOrigin.lastBearer}. Waiting is
     * simpler and more honest than a retry loop around a credential that arrives on its own.
     */
    start(): void {
        if (!currentPlatform()) {
            this.set({ state: "unsupported", reason: `${process.platform}-${process.arch} has no releases` });
            return;
        }
        this.timer = setInterval(() => void this.check(), 24 * 60 * 60 * 1000);
        this.timer.unref?.();
        setTimeout(() => void this.check(), 3 * 60 * 1000).unref?.();
    }

    stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    /** Asks the instance whether there is anything newer. Safe to call at any time. */
    async check(): Promise<UpdateState> {
        const platform = currentPlatform();
        const server = this.options.session.serverUrl();
        const bearer = this.options.origin.lastBearer();

        if (!platform) {
            return this.set({ state: "unsupported", reason: `${process.platform}-${process.arch} has no releases` });
        }
        if (!server) {
            return this.set({ state: "unsupported", reason: "No server is configured yet" });
        }
        if (!bearer) {
            return this.set({ state: "unsupported", reason: "Sign in first — the release feed needs a session" });
        }
        // In development the app runs from a checkout, where there is no packaged version to compare
        // against and electron-updater refuses outright. Saying so beats a stack trace in the log.
        if (!app.isPackaged) {
            return this.set({ state: "unsupported", reason: "Updates only apply to an installed copy" });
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
            this.options.log.warn({ err: error }, "could not check for a desktop update");
            this.set({ state: "failed", message: messageOf(error) });
        }
        return this.state;
    }

    /** Downloads what the last check found. Separate, because a download is somebody's bandwidth. */
    async download(): Promise<UpdateState> {
        if (this.state.state !== "available") {
            return this.state;
        }
        try {
            const updater = await this.ready();
            await updater.downloadUpdate();
        } catch (error) {
            this.options.log.warn({ err: error }, "could not download the desktop update");
            this.set({ state: "failed", message: messageOf(error) });
        }
        return this.state;
    }

    /**
     * Quits and installs. The last thing this process does, so anything unsaved is already saved:
     * the outbox is on disk and the CRDT documents are checkpointed on the way out.
     */
    install(): void {
        if (this.state.state !== "ready" || !this.updater) {
            return;
        }
        this.updater.quitAndInstall();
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
        // Both off: this class decides when, so that a download is a choice somebody made and an
        // install happens when they are ready rather than under their hands.
        autoUpdater.autoDownload = false;
        autoUpdater.autoInstallOnAppQuit = false;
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
