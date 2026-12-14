import { join } from "node:path";
import type { Logger } from "./logger.js";
import { LocalOrigin, type OriginOptions, type RunningOrigin } from "./origin.js";
import { Session, sessionFile, type SecretBox } from "./session.js";
import { ShellSource } from "./shell-source.js";
import { socketCaller } from "./sync/upstream-calls.js";
import { setupDefaults } from "./core/configure.js";
import { closeCopy, prepareCopy } from "./core/copy.js";
import { app, copy, sinceLaunch } from "./core/state.js";

export { configure } from "./core/configure.js";
export { backgroundPass, networkAllowed, nudge, setAway, setMetered } from "./core/network.js";
export { offline } from "./core/offline-settings.js";
export { survival } from "./core/survival.js";

/**
 * The half of the native app that is not about windows (ADR 0002, 0041, 0211).
 *
 * The session, the loopback origin, the local copy and everything that lives on it, and the
 * answers to the bridge's questions about them. It used to be the middle of `main.ts`, and it moved
 * here unchanged when a second host arrived: the desktop app runs it inside Electron's main process,
 * and the Android app runs the same file in a Node beside its WebView (`android/main.ts`). What differs
 * between the two is a {@link Host} — where the data lives, what holds a secret, how a question is put
 * to the person, and how the windows are told something — and nothing else.
 *
 * **One per process, on purpose**, which is why this is a module of functions over module state rather
 * than a class: two cores would be two origins, two peers of the same documents and two of every
 * background job, which is exactly what the desktop app's single-instance lock exists to prevent.
 */

export interface Host {
    /** Where the session file and the copies live. Electron's `userData`; the app's files dir on Android. */
    readonly userData: string;
    /** A shipped build rather than a checkout; decides whether plugin files are checked one by one. */
    readonly isPackaged: boolean;
    /** The shell the installer carries, which is the floor under the cached one (ADR 0002). */
    readonly bundledShell: string;
    /** What the operating system offers to keep a secret: Electron's `safeStorage`, Android's keystore. */
    readonly box: SecretBox;
    readonly log: Logger;
    /** Says something about the app as a whole to every window. */
    broadcast(channel: string, ...args: unknown[]): void;
    /** Asks, outside the page, whether moving to another server is what the person wants (audit H1). */
    confirmServerChange(from: string, to: string, asking: unknown): Promise<boolean>;
    /** Asks the person for a directory; the page never names a path. Undefined when they cancel. */
    chooseDirectory(purpose: "snapshot" | "restore"): Promise<string | undefined>;
    /** Puts the window that asked, and any other on the first-run page, onto the shell at `url`. */
    showShell(url: string, asking: unknown): Promise<void>;
    /** Every window showing the shell, onto the one the server now serves. */
    reloadShell(url: string): void;
    /** The bridge over HTTP, for a host with no preload (see `OriginOptions.native`). */
    readonly native?: OriginOptions["native"];
}

let enforcing: ReturnType<typeof setInterval> | undefined;

/** What the host needs to reach, once the core has started. */
export const core = {
    get session(): Session | undefined {
        return app.session;
    },
    get origin(): LocalOrigin | undefined {
        return app.origin;
    },
    get running(): RunningOrigin | undefined {
        return app.running;
    },
    get shellSource(): ShellSource | undefined {
        return app.shellSource;
    },
    /** `null` when there is no gateway at all; see `note:server` in the preload. */
    get serverOnline(): boolean | null {
        return copy.gateway ? copy.gateway.online : null;
    },
    /** The token the socket's hello carried, for a host that has to call the server itself. */
    get token(): string | undefined {
        return copy.gateway?.token;
    }
};

/**
 * Starts everything that is not a window, in the order `main.ts` describes: the session, the shell
 * source, the origin, and the copy for whoever is remembered as signed in.
 * Resolves once the origin is serving, which is when a window can be pointed at it.
 */
export async function startCore(given: Host): Promise<RunningOrigin> {
    app.host = given;
    app.log = given.log;
    const session = new Session(sessionFile(app.host.userData), app.host.box, app.log);
    app.session = session;
    const refusedServer = session.refusedServerUrl();
    if (refusedServer) {
        // Nothing below will load a shell from it, ask it for an update or dial it: `serverUrl()`
        // answers undefined while it is saved, so the app starts as one with no server and the window
        // opens on the first-run page with the reason on it (audit L14).
        app.log.warn({ server: refusedServer }, "the saved server is plain http; not connecting to it");
    }

    const shellSource = new ShellSource({
        bundled: app.host.bundledShell,
        cacheRoot: join(app.host.userData, "shell-cache"),
        session,
        log: app.log
    });
    app.shellSource = shellSource;
    const origin = new LocalOrigin({
        session,
        shell: shellSource,
        log: app.log,
        // The app's socket, once there is one (ADR 0138): the gateway is made at sign-in, after this.
        upstream: socketCaller(() => copy.gateway),
        // Proof the server answers HTTP, which behind a proxy that refuses WebSockets is the only
        // proof there is — and with no walk, the only thing that starts the access sweep there.
        serverReached: () => {
            void copy.accessSweep?.answered().catch((error: unknown) => {
                app.log.warn({ err: error }, "could not check what this account may still read");
            });
        },
        setup: setupDefaults(session),
        ...(app.host.native && { native: app.host.native })
    });
    app.origin = origin;

    prepareCopy(session);

    // Eviction is a sort over the whole table, so it runs on a timer rather than per write — a cache
    // that decides what to drop on every request spends more time deciding than fetching.
    enforcing = setInterval(() => {
        try {
            copy.store?.enforce(app.session!.policy());
        } catch (error) {
            app.log.error({ err: error }, "could not enforce the offline policy");
        }
    }, 60_000);
    enforcing.unref?.();

    const running = await origin.start();
    app.running = running;
    app.log.info({ sinceLaunchMs: sinceLaunch() }, "the local origin is serving");
    return running;
}

/**
 * **The check runs behind the window** (ADR 0002): the window opens on what this machine has, and a
 * shell that has really moved is a reload a moment later.
 */
export function refreshShellBehindTheWindow(): void {
    void Promise.resolve(app.shellSource?.refresh())
        .then((checked) => {
            if (checked?.changed && app.running) {
                app.host.reloadShell(app.running.url);
            }
        })
        .catch((error: unknown) => app.log.warn({ err: error }, "could not check the shell behind the window"));
}

/**
 * Stops the parts that stop synchronously and closes the copy, answering with the database's last
 * checkpoint — the one step that cannot finish synchronously. The host holds its exit for it.
 */
export function stopCore(): Promise<void> | undefined {
    clearInterval(enforcing);
    void app.origin?.stop();
    return closeCopy();
}

/**
 * {@link stopCore}, for when nothing may be awaited: Windows ending the session. Blocks this thread
 * until the database has closed, for at most `ms`, and answers whether it did.
 *
 * Everything `closeCopy` closes is synchronous but the database, and the database is on its own thread
 * (ADR 0041), so it can finish while this one waits. See `LocalDatabase.waitClosed` and `main.ts`.
 */
export function stopCoreNow(ms: number): boolean {
    const closing = copy.database;
    void stopCore()?.catch((error: unknown) => app.log.warn({ err: error }, "the local copy did not close cleanly"));
    return closing ? closing.waitClosed(ms) : true;
}

/**
 * The outbox panel's commands — `discard` or `retry` one item, `send` everything now, or nothing to
 * just ask — answered with what is waiting. A refusal when there is no local copy to send from.
 */
export async function outboxCommand(command: unknown): Promise<unknown> {
    if (!copy.outbox) {
        return { ok: false, message: "This machine keeps nothing to send later." };
    }
    const request = (command ?? {}) as { action?: string; id?: string };
    if (request.action === "discard" && request.id) {
        copy.outbox.remove(request.id);
    } else if (request.action === "retry" && request.id) {
        copy.outbox.retry(request.id);
        await copy.courier?.drain();
    } else if (request.action === "send") {
        await copy.courier?.drain();
    }
    return { ok: true, items: copy.outbox.visible(), count: copy.outbox.count() };
}
