import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { match, url } from "@note/protocol";
import type { Logger } from "./logger.js";
import { awayHolds } from "./away.js";
import { buildDefaults } from "./build-defaults.js";
import type { SetupDefaults } from "./setup-page.js";
import { LocalOrigin, type OriginOptions, type RunningOrigin } from "./origin.js";
import { plaintextRefused, Session, sessionFile, type SecretBox } from "./session.js";
import { ShellSource } from "./shell-source.js";
import { loadKey, type Sealer } from "./store/crypto.js";
import { LocalStore, type OfflinePolicy } from "./store/store.js";
import { byType, type LocalStorageReport } from "./store/usage.js";
import { Outbox } from "./store/outbox.js";
import { batchWithPendingEdits } from "./store/pending-edits.js";
import { Backfill, type BackfillProgress } from "./store/backfill.js";
import { pushedPosition, pushSince, rememberPush } from "./store/watermarks.js";
import { PluginAssets } from "./store/plugin-assets.js";
import { OfflineContainers } from "./store/containers.js";
import { LocalDatabase } from "./store/database.js";
import { ContainerModel, filterFieldsIn } from "./store/model.js";
import { PermissionRefresh } from "./store/permission-refresh.js";
import { AccessSweep } from "./store/access-sweep.js";
import { BlobCopy } from "./store/blob-copy.js";
import { Projection } from "./store/projection.js";
import { excerptTypesIn, LocalSearch } from "./store/search.js";
import { Snapshots, UnreadableSnapshot } from "./store/snapshot.js";
import { restore, type RestoreProgress } from "./sync/restore.js";
import { Courier } from "./sync/courier.js";
import { LocalUploads } from "./store/uploads.js";
import { LocalDocuments } from "./sync/documents.js";
import { SyncGateway } from "./sync/gateway.js";
import { forgetContainer as forgetOne, forgetUntracedSources } from "./store/forget.js";
import { VpnRoute } from "./vpn/tunnel.js";
import type { VpnMode, VpnSettings } from "./vpn/settings.js";

/**
 * The half of the native app that is not about windows (ADR 0002, 0041, 0048, 0211).
 *
 * The session, the loopback origin, the local copy and everything that lives on it, the VPN, and the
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
    /** The VPN helper, where this build has one (ADR 0048). */
    readonly tunnelBinary: string | undefined;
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

let host: Host;
let log: Logger;
let origin: LocalOrigin | undefined;
let running: RunningOrigin | undefined;
let session: Session | undefined;
let shellSource: ShellSource | undefined;
let store: LocalStore | undefined;
let gateway: SyncGateway | undefined;
let documents: LocalDocuments | undefined;
let outbox: Outbox | undefined;
let search: LocalSearch | undefined;
let database: LocalDatabase | undefined;
let projection: Projection | undefined;
let model: ContainerModel | undefined;
let blobCopy: BlobCopy | undefined;
/**
 * The denominator the **push** learned, kept because the walk may never learn one of its own.
 *
 * Both paths fill the same copy and a person watching a bar should not be able to tell which is
 * running, so whichever hears the number first reports it. The walk's own is preferred when it has
 * one — it comes from the same place — and this is what covers a copy the push filled.
 *
 * Cleared with the copy it describes: it is a fact about one account's set of readable containers.
 */
let pushTotal: number | undefined;

/**
 * Whether the connection is metered, as the operating system says (ADR 0211). `null` is a platform
 * that cannot say — macOS, a Linux without NetworkManager — and is treated as not metered: a copy that
 * never fills because nobody could ask is worse than the one bill it might have spared.
 */
let metered: boolean | null = null;
/** Starts the background work again; set while a copy is open. */
let resumeBackground: (() => void) | undefined;

/**
 * Whether the copy may do its **background** work now: the "Everything" walk, the files behind it,
 * and the plugins' code. Off on a metered connection unless the person allowed it, which by default
 * they have not. What a window asks for itself is never held back — somebody opening a page on a
 * phone's data plan wants that page — and neither are the socket's pushed rows, which are the size of
 * the changes and nothing more.
 */
function backgroundAllowed(): boolean {
    return metered !== true || session?.meteredSync() === true;
}

/**
 * Whether nobody has the app open (ADR 0211). Only the Android host says so: a desktop's hidden
 * window is still a window somebody expects to be current, while a phone's app off the screen is not.
 */
let away = false;
/** Set while a background pass runs, which is allowed the VPN it would otherwise not have. */
let passing = false;
/** Set while the Android app saves a file read through this origin ({@link setDownloading}). */
let downloading = false;
let vpnIdle: ReturnType<typeof setTimeout> | undefined;
/** How long the VPN outlives the app leaving the screen. */
const vpnIdleMs = 5 * 60_000;

/**
 * Whether this process may use the network at all. With the app off the screen, a metered connection
 * is used for **nothing** — no socket, so no live updates, no refreshes, no outbox, no VPN — unless the
 * person allowed background syncing on one. Pushed notifications still arrive: Google's connection
 * is the phone's, not this app's, which is what the push was designed for.
 */
export function networkAllowed(): boolean {
    return !away || backgroundAllowed();
}

/**
 * Puts the socket and the tunnel where {@link networkAllowed}, {@link away} and a pass say.
 *
 * **Away, the socket is down except during a pass.** Android takes a cached app's network within
 * seconds of it leaving the screen and freezes it within minutes (ADR 0211), so a socket kept for
 * "live updates" while away is a socket that silently stops; the pass, which runs as a WorkManager job,
 * is the one time the network is really there. Notifications are the push's job, not the socket's.
 */
function applyAway(): void {
    const holds = awayHolds({
        away,
        allowed: networkAllowed(),
        passing,
        downloading,
        // Idle once the five minutes are up: the timer is pending until then, and cleared on return.
        idleDue: vpnIdle === undefined
    });
    gateway?.hold(holds.socket);
    void vpn?.hold(holds.vpn);
}

/**
 * The Android app says whether it is saving a file out of this origin (`DownloadService.kt`), which
 * keeps the VPN up for as long as it does ({@link awayHolds}). Android keeps the process itself alive
 * and online for that long, because the download runs in a foreground service.
 */
export function setDownloading(value: boolean): void {
    if (value === downloading) {
        return;
    }
    downloading = value;
    log.info({ downloading: value }, "a download holds the network");
    applyAway();
}

/**
 * The VPN's five minutes are up now, whatever this process's own timer says. Android's freezer stops
 * that timer with the rest of the process, so the Android host is told by a WorkManager job instead,
 * which thaws the process to deliver it (ADR 0211).
 */
export function vpnIdleNow(): void {
    if (!away) {
        return;
    }
    clearTimeout(vpnIdle);
    vpnIdle = undefined;
    applyAway();
}

/**
 * The host says whether the app is on the screen. Leaving it starts the VPN's five minutes and, on a
 * metered connection, puts the socket down at once; coming back undoes both.
 */
export function setAway(value: boolean): void {
    if (value === away) {
        return;
    }
    away = value;
    clearTimeout(vpnIdle);
    vpnIdle = undefined;
    if (away) {
        vpnIdle = setTimeout(() => {
            vpnIdle = undefined;
            applyAway();
        }, vpnIdleMs);
        vpnIdle.unref?.();
    }
    applyAway();
    if (!away) {
        nudge();
    }
}

/** The host says what the network is. Changes are acted on at once, in both directions. */
export function setMetered(value: boolean | null): void {
    if (value === metered) {
        return;
    }
    const was = backgroundAllowed();
    metered = value;
    const now = backgroundAllowed();
    log.info({ metered: value, background: now }, "the connection's cost changed");
    if (was && !now) {
        backfill?.stop("The connection is metered, so it stopped where it was.");
    } else if (!was && now) {
        resumeBackground?.();
    }
    applyAway();
    host.broadcast("note:offline-changed");
}

/** Milliseconds since this process started, for the launch's own log lines. See `main.ts`. */
function sinceLaunch(): number {
    return Math.round(process.uptime() * 1000);
}

/** What the host needs to reach, once the core has started. */
export const core = {
    get session(): Session | undefined {
        return session;
    },
    get origin(): LocalOrigin | undefined {
        return origin;
    },
    get running(): RunningOrigin | undefined {
        return running;
    },
    get shellSource(): ShellSource | undefined {
        return shellSource;
    },
    get vpn(): VpnRoute | undefined {
        return vpn;
    },
    /** `null` when there is no gateway at all; see `note:server` in the preload. */
    get serverOnline(): boolean | null {
        return gateway ? gateway.online : null;
    },
    /** The token the socket's hello carried, for a host that has to call the server itself. */
    get token(): string | undefined {
        return gateway?.token;
    }
};

/**
 * Starts everything that is not a window, in the order `main.ts` describes: the session, the VPN's
 * decision, the shell source, the origin, and the copy for whoever is remembered as signed in.
 * Resolves once the origin is serving, which is when a window can be pointed at it.
 */
export async function startCore(given: Host): Promise<RunningOrigin> {
    host = given;
    log = given.log;
    session = new Session(sessionFile(host.userData), host.box, log);
    const refusedServer = session.refusedServerUrl();
    if (refusedServer) {
        // Nothing below will load a shell from it, ask it for an update or dial it: `serverUrl()`
        // answers undefined while it is saved, so the app starts as one with no server and the window
        // opens on the first-run page with the reason on it (audit L14).
        log.warn({ server: refusedServer }, "the saved server is plain http; not connecting to it");
    }

    // Before anything reaches for the network. Where the server is inside a university network this
    // is the only way to it, and `auto` will have decided within a few seconds whether it is needed
    // (ADR 0048).
    if (!host.tunnelBinary) {
        log.info("no VPN helper in this build; the server has to be reachable directly");
    }
    vpn = new VpnRoute({
        session,
        ...(host.tunnelBinary && { binary: host.tunnelBinary }),
        log,
        onChange: () => {
            host.broadcast("note:vpn-changed");
            // A tunnel that just came up is a way to the server the socket's backoff knows nothing
            // about — the common case being a background pass that lifted the VPN's hold.
            if (vpn?.status().state === "up") {
                nudge();
            }
        }
    });

    shellSource = new ShellSource({
        bundled: host.bundledShell,
        cacheRoot: join(host.userData, "shell-cache"),
        session,
        log
    });
    origin = new LocalOrigin({
        session,
        shell: shellSource,
        log,
        route: vpn,
        setup: setupDefaults(session),
        ...(host.native && { native: host.native })
    });

    // The local copy (ADR 0041). Absent when the operating system offers no keyring to hold its key:
    // the app then runs online-only, which is a refusal rather than a silent downgrade of the one
    // thing somebody asked for when they chose to keep a copy.
    sealer = loadKey(host.box, session.storeKey(), (value) => session!.rememberStoreKey(value));
    if (!sealer) {
        log.warn("no OS keyring; this machine keeps no local copy");
    }
    /*
     * And it belongs to an account (ADR 0112). It is opened for whoever the session says is signed
     * in — now, when a launch remembers somebody, or at the sign-in that first says who — and when a
     * different account signs in on this installation the open copy is closed and that account's is
     * opened instead. The closed one is not deleted: it is still its owner's copy, and a backup is
     * the second thing a copy is for (ADR 0045).
     */
    const remembered = session.user();
    if (sealer && remembered) {
        openCopy({ id: remembered.id, email: remembered.email });
    } else if (sealer) {
        log.info("nobody is signed in yet; the local copy opens at sign-in");
    }
    session.onUserChanged((user) => {
        if (!sealer || copyAccount?.id === user.id) {
            return;
        }
        if (copyAccount) {
            log.info({ from: copyAccount.email, to: user.email }, "another account signed in; swapping the local copy");
        }
        void closeCopy();
        openCopy({ id: user.id, email: user.email });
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

    /*
     * The tunnel, if the settings ask for one — **beside the origin, not ahead of it** (ADR 0041).
     *
     * It used to be awaited here so that the shell check would go through it, and the check has run
     * behind the window since ADR 0002: {@link refreshShellBehindTheWindow} waits for this instead.
     * Awaited here, it was the window waiting for the network. With no network at all, `auto` spent
     * four seconds asking whether the server answers directly and then failed to find the gateway's
     * name, and the origin started serving at 16.6 s — on the one launch where the copy was all there
     * was to show. The socket dials when it dials; a tunnel that comes up afterwards nudges it.
     */
    routing = vpn
        .refresh()
        .then(() =>
            log.info({ sinceLaunchMs: sinceLaunch(), vpn: vpn?.status().state }, "the route to the server is decided")
        )
        .catch((error: unknown) => log.warn({ err: error }, "could not decide the route to the server"));

    running = await origin.start();
    log.info({ sinceLaunchMs: sinceLaunch() }, "the local origin is serving");
    return running;
}

/**
 * **The check runs behind the window** (ADR 0002): the window opens on what this machine has, and a
 * shell that has really moved is a reload a moment later.
 */
export function refreshShellBehindTheWindow(): void {
    // Through the tunnel when there is to be one: asked before it is up, a server inside the
    // university answers nothing, and the check would settle for the bundled floor.
    void (routing ?? Promise.resolve())
        .then(() => shellSource?.refresh())
        .then((checked) => {
            if (checked?.changed && running) {
                host.reloadShell(running.url);
            }
        })
        .catch((error: unknown) => log.warn({ err: error }, "could not check the shell behind the window"));
}

/** Waking up, which is the moment everything on the other side of the gap may be gone. */
export function nudge(): void {
    gateway?.serverAnswered();
}

/** Resolves once `ready()` holds or `until` passes, polling; answers which it was. */
async function waitFor(ready: () => boolean, until: number): Promise<boolean> {
    while (!ready()) {
        if (Date.now() >= until) {
            return false;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return true;
}

export interface BackgroundPass {
    /**
     * What the pass got to: no copy to work on, nobody signed in (the server ended the session, or
     * never had one), a metered connection the person has not allowed, no server to reach, or done.
     * Only `unreachable` is worth trying again soon.
     */
    outcome: "no-copy" | "signed-out" | "metered" | "unreachable" | "done";
    /** Whether the copying half ran, or was held back by a metered connection (ADR 0211). */
    copied: boolean;
    sent: number;
}

/**
 * One background pass, for a host the operating system wakes rather than keeps (ADR 0211): the
 * Android app's periodic job. The desktop app never calls this — it is running, and its timers are
 * the pass.
 *
 * Connected, then what is waiting is sent, then — where the network allows — the walk and the files
 * run until they finish or `deadline` passes. The pushed rows need nothing: they arrive on the socket
 * the moment it is welcomed, which is the first thing waited for.
 */
export async function backgroundPass(deadline: number): Promise<BackgroundPass> {
    if (!store || !gateway) {
        return { outcome: "no-copy", copied: false, sent: 0 };
    }
    if (!networkAllowed()) {
        return { outcome: "metered", copied: false, sent: 0 };
    }
    // The VPN is the pass's for as long as it runs, even after the app's five minutes (ADR 0211).
    passing = true;
    try {
        applyAway();
        return await passWithTheNetwork(deadline);
    } finally {
        passing = false;
        applyAway();
    }
}

async function passWithTheNetwork(deadline: number): Promise<BackgroundPass> {
    if (!gateway) {
        return { outcome: "no-copy", copied: false, sent: 0 };
    }
    // No refresh cookie is no socket, however long it is waited for — and it can go while waiting,
    // when the headless window's refresh is refused.
    const signedOut = (): boolean => session?.refreshCookie() === undefined;
    if (signedOut()) {
        return { outcome: "signed-out", copied: false, sent: 0 };
    }
    await waitFor(() => gateway?.online === true || signedOut(), Math.min(deadline, Date.now() + 45_000));
    if (gateway?.online !== true) {
        return { outcome: signedOut() ? "signed-out" : "unreachable", copied: false, sent: 0 };
    }
    const waiting = outbox?.count().waiting ?? 0;
    await courier?.drain();
    const sent = Math.max(0, waiting - (outbox?.count().waiting ?? 0));
    const copied = backgroundAllowed();
    if (copied) {
        resumeBackground?.();
        // Given a moment to start, then watched until it stops or the deadline comes.
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        await waitFor(() => backfill?.progress().state !== "running", deadline);
    }
    // Rows pushed in the meantime settle into the index; a few seconds is what a quiet socket needs.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(5_000, deadline - Date.now()))));
    documents?.flush();
    return { outcome: "done", copied, sent };
}

/**
 * Stops the parts that stop synchronously and closes the copy, answering with the database's last
 * checkpoint — the one step that cannot finish synchronously. The host holds its exit for it.
 */
export function stopCore(): Promise<void> | undefined {
    clearInterval(enforcing);
    // The helper exits on its own when this process goes — it watches the pipe — but saying so is
    // what makes the gateway free the session now rather than when it times out.
    vpn?.stop();
    void origin?.stop();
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
    const closing = database;
    void stopCore()?.catch(() => undefined);
    return closing ? closing.waitClosed(ms) : true;
}

/** {@link forgetOne}, against this process's copy. See `store/forget.ts` for what it drops and why. */
function forgetContainer(containerId: string): void {
    forgetOne(containerId, store, projection, documents);
}

let snapshots: Snapshots | undefined;
let offlineContainers: OfflineContainers | undefined;
let backfill: Backfill | undefined;
/** The reconnect's access sweep (ADR 0103). Built with the copy, and asked at every welcome. */
let accessSweep: AccessSweep | undefined;
let backfilling: ReturnType<typeof setInterval> | undefined;
let pluginAssets: PluginAssets | undefined;
let copyingPlugins: ReturnType<typeof setInterval> | undefined;
let courier: Courier | undefined;
let vpn: VpnRoute | undefined;
/** The VPN's first decision at launch, which the shell check waits for. See `startCore`. */
let routing: Promise<void> | undefined;
let enforcing: ReturnType<typeof setInterval> | undefined;
/** The store's key, when the operating system will hold one. Absent means no local copy, ever. */
let sealer: Sealer | undefined;
/** Whose copy is open (ADR 0112). Undefined while nobody is signed in, or there is no keyring. */
let copyAccount: { id: string; email: string } | undefined;
/** What a restore that is running has done so far, so the settings panel can draw a bar (ADR 0045). */
let restoring: RestoreProgress | undefined;
/** Where one account's copy lives: its own directory, so that opening one never touches another. */
/**
 * The walk's progress, with a denominator from whichever half of the copy knows one.
 *
 * The walk learns it from `firstCopy` and the push from its own frames; they are the same number
 * from the same place (`readableSet`), and a copy filled by one should not report differently from a
 * copy filled by the other. Absent from both against a server too old to send it, and absent stays
 * absent — a shell that is handed a zero draws a copy of nothing.
 */
function withTotal(
    progress: BackfillProgress,
    completedAt: string | undefined
): BackfillProgress & { completedAt: string | undefined } {
    const total = progress.total ?? pushTotal;
    return { ...progress, ...(total !== undefined && { total }), completedAt };
}

function copyDirectory(userData: string, accountId: string): string {
    return join(userData, "local", "accounts", accountId);
}

/**
 * A copy made before copies belonged to accounts (ADR 0112) sat directly in `local/`. It was that
 * account's all along — there was only ever one — so the first account to sign in after the change
 * takes it over, by moving the files rather than reading them back. Once, and only into a directory
 * that does not exist yet: a second account arriving later finds nothing to adopt and starts empty.
 */
function adoptLegacyCopy(userData: string, target: string): void {
    const local = join(userData, "local");
    if (existsSync(target) || !existsSync(local)) {
        return;
    }
    const entries = readdirSync(local).filter((entry) => entry !== "accounts");
    if (!entries.some((entry) => /^(store|outbox)\.sqlite|^index\.pglite/.test(entry))) {
        return;
    }
    mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const entry of entries) {
        try {
            renameSync(join(local, entry), join(target, entry));
        } catch (error) {
            log.warn({ err: error, entry }, "could not move part of the older local copy into the account's");
        }
    }
    log.info({ target, entries: entries.length }, "adopted the local copy made before copies were per account");
}

/**
 * Throws away every account's copy but the open one.
 *
 * Only on a change of server. A copy belongs to an account and holds one *instance's* rows, and
 * nothing in its directory name says which instance — so a copy made against the old server would be
 * opened as the new server's copy the next time that person signs in here. The open account's own
 * copy is not touched here: it is emptied in place, because it is open.
 */
function removeOtherCopies(userData: string): void {
    const accounts = join(userData, "local", "accounts");
    let entries: string[];
    try {
        entries = readdirSync(accounts);
    } catch {
        return;
    }
    for (const entry of entries) {
        if (entry === copyAccount?.id) {
            continue;
        }
        try {
            rmSync(join(accounts, entry), { recursive: true, force: true, maxRetries: 3 });
            log.info({ account: entry }, "removed another account's copy of the server this app has left");
        } catch (error) {
            log.warn({ err: error, account: entry }, "could not remove another account's copy");
        }
    }
}

/** How many accounts other than the open one keep a copy on this machine. They are kept, closed. */
function otherCopies(userData: string): number {
    try {
        return readdirSync(join(userData, "local", "accounts")).filter((entry) => entry !== copyAccount?.id).length;
    } catch {
        return 0;
    }
}

/**
 * Opens one account's copy and everything that lives on it (ADRs 0041 and 0042),
 * and attaches it to the origin. The mirror of {@link closeCopy}.
 */
function openCopy(account: { id: string; email: string }): void {
    const openingAt = Date.now();
    if (!sealer || !session || !origin) {
        return;
    }
    const userData = host.userData;
    const dir = copyDirectory(userData, account.id);
    adoptLegacyCopy(userData, dir);
    // This account's only, like the session file: the copy is sealed, but the directory names say which
    // accounts have used this machine. `local/` and `accounts/` are made here too when they are new.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    copyAccount = account;
    const held = session;
    const key = sealer;

    store = new LocalStore(join(dir, "store.sqlite"), key, log);

    // The peer in the middle (ADR 0042). It needs somewhere to keep documents, so it exists only
    // where the local copy does — an installation that keeps nothing forwards the socket instead, and
    // is exactly as offline-capable as a browser tab, which is what "nothing" means.
    documents = new LocalDocuments(store, log);
    /**
     * The local copy's database (ADR 0041), and the index that lives in it.
     *
     * Started here and **not awaited**, and on **a thread of its own** (ADR 0041). Not awaiting it
     * was never enough: PGlite runs where it is constructed, and an open that replays a log after an
     * unclean exit is seconds of Postgres on whatever thread that is — which here was the one serving
     * the window its shell. Nothing on the launch path searches, and every query waits for the open.
     */
    // The copy's directory, not a file: the database is a Postgres datadir whose blocks are sealed
    // (ADR 0041), and it knows the two names inside it — the one it uses and the one it imports from.
    database = new LocalDatabase(dir, key, log, { thread: true });
    projection = new Projection(database, store, documents, log);
    model = new ContainerModel(database, () => filterFieldsIn(store?.get("/api/container-types")));
    search = new LocalSearch(database, () => excerptTypesIn(store?.get("/api/container-types")));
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
    snapshots = new Snapshots(store, documents, held, log, model);
    const openedStore = store;
    /*
     * A share changed above rows this copy holds (ADR 0103). The server re-sends the one container the
     * grant is on; this notices its level moved and reads again what is beneath it.
     */
    const permissionRefresh = new PermissionRefresh({
        held: (ids) => model!.permissions(ids),
        descendants: async (containerId) => (await projection?.descendants(containerId)) ?? [],
        fetch: async (path) => origin?.peek(path),
        apply: async (rows) => projection?.apply(rows),
        // What a batch answer leaves out is not readable any more (ADR 0132, 0103), and a row this
        // copy holds that is not readable any more is one it must not keep.
        forget: forgetContainer,
        log
    });
    /*
     * The files half of the read path (ADR 0103). It writes through the proxy's own `keep`, which is
     * what puts a listing in front of the projection and a body under the URL the shell asks at —
     * `origin` is attached below and exists by the time anything arrives, because nothing arrives
     * before a socket is welcomed.
     */
    blobCopy = new BlobCopy({
        wanted: () => held.policy().mode === "all" && backgroundAllowed(),
        holds: (paths) => origin?.holdsAll(paths) ?? new Set<string>(),
        keep: (path, contentType, body, encoding) => origin?.keep(path, contentType, body, encoding),
        ask: (items) => gateway?.askForBlobs(items) ?? false,
        // From the listings already on disk, which is what lets a connection pick up a copy an
        // earlier one did not finish. `model` reads the projection's own table.
        listed: (after, limit) => model!.listedBlobs(after, limit),
        log
    });
    gateway = new SyncGateway({
        session: held,
        documents,
        log,
        route: vpn,
        // The window's socket ends in this process, so it is open whether or not there is a
        // server and the shell cannot tell the difference from where it stands. This is the only
        // way it ever finds out.
        onChange: (online) => {
            host.broadcast("note:server-changed", online);
            if (online) {
                /*
                 * **What was queued goes now**, not at the courier's next sweep, up to fifteen seconds
                 * later: until it does, a message sent with no server says it is waiting on a
                 * connection the app has just told everybody it has. The welcome is also when the
                 * courier has a token at all — it is the socket's.
                 */
                void courier?.drain();
                /*
                 * A welcome is the one moment this machine knows it has been away, and a revoke or a
                 * move made while it was away is pushed to nobody (ADR 0103). Not awaited, and bounded
                 * inside — see `store/access-sweep.ts` for what it costs.
                 */
                void accessSweep?.connected().catch((error: unknown) => {
                    log.warn({ err: error }, "could not check what this account may still read");
                });
            }
        },
        // The live half of ADR 0103: a container deleted while this app is running leaves the copy
        // now, rather than at whatever full pass next happens to notice it is gone.
        onContainerGone: (containerId) => forgetContainer(containerId),
        /*
         * The container read path (ADR 0103): one frame out per connection, batches in.
         *
         * The push resumes from its **own** mark, floored by the walk's — see `store/watermarks.ts`
         * for why those are two questions rather than one. A machine that filled its copy over HTTP
         * and then reconnects continues from where that got to; one that holds nothing asks for
         * everything and is answered from the ACL-scoped scan.
         */
        containers: {
            since: () => pushSince(openedStore),
            asHeld: (rows) => (outbox ? batchWithPendingEdits(rows, outbox.pendingEdits()) : rows),
            apply: async (batch) => {
                if (typeof batch.total === "number") {
                    pushTotal = batch.total;
                }
                const live = batch.rows.filter((row) => !row.deletedAt);
                // Before the write, because afterwards the level it replaced is gone. See
                // `store/permission-refresh.ts`.
                const moved = await permissionRefresh.changed(live).catch(() => [] as string[]);
                await projection?.apply(live);
                if (moved.length > 0) {
                    void permissionRefresh.refresh(moved).catch((error: unknown) => {
                        log.warn({ err: error }, "could not read a shared subtree again");
                    });
                }
                for (const row of batch.rows) {
                    // Truthiness, not `!== null`: a row is in the trash when it says so, and a field
                    // an older server did not send is not a deletion.
                    if (row.deletedAt) {
                        forgetContainer(row.id);
                    }
                }
                for (const id of batch.removed) {
                    forgetContainer(id);
                }
                /*
                 * Containers a move or a withdrawn share took out of what this account reads
                 * (ADR 0103). Not `removed`: they still exist, and something beneath one may still be
                 * readable through another grant — so the id is forgotten and what was held beneath it
                 * is asked about again, through the ACL. Ids this copy never held cost nothing.
                 *
                 * Not awaited: it is a request, and the batch in front of it must not wait on one.
                 */
                if (batch.unreadable && batch.unreadable.length > 0) {
                    void permissionRefresh.withdraw(batch.unreadable).catch((error: unknown) => {
                        log.warn({ err: error }, "could not apply what this account may no longer read");
                    });
                }
                for (const document of batch.documents) {
                    gateway?.adopt(document.containerId, document.kind);
                }
                /*
                 * **A live frame is somebody's change, and says nothing about where this copy stands**
                 * (ADR 0103). It is sent to every connected reader the moment a container changes,
                 * with `watermark: 0` and `complete: true` for the installed apps that read those two
                 * fields unconditionally — so taking them at face value reset this copy's mark to
                 * zero, which cost a full ACL-scoped copy on every reconnect, and marked every level
                 * listed on the strength of one row.
                 *
                 * Its rows, removals and unreadable ids are applied above like any other frame. Only
                 * the position is not this frame's to give.
                 */
                const position = pushedPosition(batch);
                if (!position) {
                    return;
                }
                /*
                 * **The push's watermark last, and only what was actually applied.**
                 *
                 * Written per batch rather than at the end, so a connection that drops half way
                 * through a first copy has still made progress and the next one continues. Written
                 * after the rows, so a crash in between costs a repeat rather than a gap — every
                 * operation above is idempotent, and the copy would rather do a batch twice than
                 * never.
                 */
                rememberPush(openedStore, position.watermark);
                if (position.complete) {
                    /*
                     * Level with the server, so every level this copy holds is known in full — the
                     * same claim `Backfill.copyEverything` makes and for the same reason (ADR 0135,
                     * 0103). It is true because the set is closed: the copy holds every container
                     * this account can read, so it holds every child of every one of them.
                     *
                     * **The whole copy, not this frame's rows** — `complete` rides the last frame of
                     * the last page, so marking `batch.rows` marked the final few hundred and left
                     * every level before them refusing offline.
                     */
                    await projection?.markEveryLevelListed();
                }
            }
        },
        // What those containers hold, over the same socket (ADR 0103). Its presence is what asks
        // for the files at all — an installation with no copy passes nothing here and is sent
        // nothing, which is what a browser tab already is.
        blobs: blobCopy,
        // Kept beside the copy rather than in the session file: it describes what is in the
        // store, and it dies with the store's contents (see `LocalStore.clear`).
        registryVersion: {
            read: () => {
                const written = Number(openedStore.meta(registryVersionKey));
                return Number.isInteger(written) && written >= 0 ? written : undefined;
            },
            write: (version) => {
                openedStore.setMeta(registryVersionKey, String(version));
                // Called only when the number actually moved, which makes it the one moment
                // there is anything to do: a plugin was installed, upgraded, enabled or
                // disabled. The timer below is then only a safety net for a socket that never
                // connected, rather than the way this is normally noticed.
                void pluginAssets?.run();
            }
        },
        // The launch reads the origin answers from the copy, kept level by the socket (ADR 0135).
        // Through the origin because the store is keyed by the URL a window asks with.
        launchReads: {
            refresh: (read) => origin?.refreshLaunchRead(read) ?? Promise.resolve(false)
        }
    });
    outbox = new Outbox(join(dir, "outbox.sqlite"), key, log);
    // What this machine changed with no server stays changed here until it is delivered, whatever
    // the server says about the container meanwhile (`store/pending-edits.ts`).
    const queued = outbox;
    projection.layOver(() => queued.pendingEdits());
    offlineContainers = new OfflineContainers(store, documents, outbox, log, projection, model);
    // Files taken on this machine and delivered from it (ADR 0227). Their bytes are the one thing in
    // the copy that exists nowhere else until they are delivered, so the size limit keeps them.
    const uploads = new LocalUploads(store, outbox, log);
    store.keepWhile(() => uploads.keptPaths());
    courier = new Courier({
        session: held,
        outbox,
        log,
        // The only place an access token ever appears in this process is the socket's hello, and
        // the gateway is what sees it. A courier with no token waits, which is the same thing it
        // does with no network.
        token: () => (networkAllowed() ? gateway?.token : undefined),
        store,
        onChange: () => host.broadcast("note:outbox-changed"),
        delivered: (item, answer) => {
            if (item.method === "PUT") {
                uploads.delivered(item.path, answer);
            } else if (
                item.method === "PATCH" &&
                answer !== undefined &&
                match("PATCH", item.path.split("?", 1)[0]!) === "blobUpdate"
            ) {
                // A file's flag changed with no server (`LocalOrigin.safetyOffline`): the platform's
                // row, now that it has one, into every listing that names those bytes.
                projection?.absorb("application/json", Buffer.from(JSON.stringify(answer)), item.path);
            }
        }
    });
    const delivering = courier;
    uploads.connect(() => delivering.drain());
    courier.start();
    // Something may have been waiting since the last time this machine was on. Tried once at
    // startup rather than only on the sweep, so opening the app is enough to send it.
    setTimeout(() => void courier?.drain(), 2_000).unref?.();

    origin.attachCopy({
        store,
        gateway,
        search,
        projection,
        model,
        containers: offlineContainers,
        uploads,
        outbox: {
            queue: outbox,
            // Which actions may wait is the plugin's declaration, read from the registry the
            // shell has already fetched — which the local copy is holding, so this works with no
            // server, which is the only time it is asked.
            deferrable: (pluginId, action) => deferrableActions(pluginId).includes(action)
        }
    });

    /**
     * The "Everything" walk (ADR 0041), when that is the setting.
     *
     * Considered on a timer rather than started once, for the same reason the updater waits: it goes
     * through the proxy carrying the window's own bearer, and at launch the window has not made a
     * request yet. A pass that finds no credential stops without a watermark, so the next tick picks
     * it up — and a pass that finished recently is left alone rather than re-walked, which is what
     * makes a frequent tick free.
     *
     * **One pass per launch is not "recently".** See `consider`.
     */
    /** Whether a pass has run to the end since this copy was opened. See `consider` below. */
    let walkedThisLaunch = false;
    const attachedTo = origin;
    backfill = new Backfill({
        warm: (path) => attachedTo.warm(path),
        // Not `warm` with a flag: see `LocalOrigin.peek` for the release that flag spent being dropped.
        peek: (path) => attachedTo.peek(path),
        held: (path) => attachedTo.held(path),
        keep: (path, contentType, body) => attachedTo.keep(path, contentType, body),
        store,
        documents,
        log,
        // What the change feed's removals drop. See `forgetContainer`.
        forget: forgetContainer,
        // And what a withdrawn share drops, which is the one disappearance no feed reports.
        levelsKnown: async (containerIds) => projection?.markManyListed(containerIds),
        descendants: async (containerId) => (await projection?.descendants(containerId)) ?? [containerId],
        // A share appeared: a picture that traced to nothing this account could read may trace now.
        accessGained: () => {
            const forgotten = forgetUntracedSources(openedStore);
            log.info({ forgotten }, "let go of blob sources that named nothing, after a share appeared");
        },
        // Only the ends of a pass: `report` fires on every request, and a line per request in
        // the log would be the copy's own noise drowning out everything it was copying past.
        onProgress: (progress) => {
            if (progress.state === "done") {
                walkedThisLaunch = true;
            }
            if (progress.state !== "running") {
                log.info({ ...progress }, "the local copy's pass ended");
            }
        }
    });
    /*
     * And what no frame can carry: a share withdrawn, or a container moved out of one, while this
     * machine was not connected (ADR 0103). In every mode that keeps rows, because every one of them
     * now keeps pushed rows — "Everything" is about bodies, not about who may read what.
     */
    accessSweep = new AccessSweep({
        wanted: () => held.policy().mode !== "nothing",
        shares: async () => backfill?.reconcileSharesNow(),
        held: async () => (copyAccount ? ((await model?.notOwnedBy(copyAccount.id)) ?? []) : []),
        verify: async (ids) => (await permissionRefresh.verify(ids)) ?? false,
        log
    });
    const consider = (): void => {
        if (held.policy().mode !== "all" || !backgroundAllowed()) {
            return;
        }
        const last = backfill?.completedAt();
        /*
         * The six-hour gate, and the one launch it does not apply to.
         *
         * It is right for a window that has been open all day, and wrong for the moment this app
         * starts — the one moment it is *known* to have missed whatever happened while it was
         * closed. Somebody who makes a page in the browser, opens the app, sees it in the sidebar
         * (the shell is online, so that came from the server), and then finds the settings line's
         * item count unmoved and the page blank offline is watching this gate, not a copy that is
         * working. The walk skips every body it already holds, so a pass over a copy that is
         * already current is the listings and the documents and nothing else.
         *
         * Gated on a pass having *finished* rather than on a tick having happened, because the
         * first tick of a launch is very often the one where the window has not signed in yet and
         * there is nothing to ask with. That stands down without a watermark, and this is what
         * lets the next tick pick it up.
         */
        if (walkedThisLaunch && last && Date.now() - Date.parse(last) < 6 * 60 * 60 * 1000) {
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
     * The plugins' own code (ADR 0102).
     *
     * On **every** setting that keeps anything, not only "Everything": the walk above copies
     * content, and this copies the machinery that draws it. A document copied without the
     * document plugin's chunks is a container that cannot be opened, which is the same as not
     * having copied it.
     *
     * Its own timer, and a slow one. A pass that finds the registry where it left it asks nothing
     * of anything (ADR 0102), and one that finds it moved asks for fifteen fingerprints — so the
     * cost of asking often is nearly zero, and the answer only changes when a plugin is installed
     * or upgraded, so there is no reason to ask often either. Five minutes picks up an upgrade
     * while somebody is still at the machine.
     */
    pluginAssets = new PluginAssets({
        warm: (path) => attachedTo.warm(path),
        holds: (path) => attachedTo.holds(path),
        // What the prune reads and writes. The store is the only thing that knows which files of a
        // bundle are still here after five upgrades; the platform is the only thing that knows which
        // of them are still wanted.
        stored: (prefix) => openedStore.pathsUnder(prefix),
        forget: (path) => openedStore.forget(path),
        // The socket is told when the plugins change, so nothing here has to go and look.
        version: () => gateway?.registryVersion,
        // Development checks every file; a shipped app trusts the fingerprints. `isPackaged` is the
        // honest test for "this is a checkout": `npm run desktop:dev` runs through the Electron CLI
        // and rebuilds its plugins all day, and NOTE_PLUGIN_VERIFY is the same lever for an installed
        // app whose copy is suspected of having lost something.
        verify: () => !host.isPackaged || process.env.NOTE_PLUGIN_VERIFY === "1",
        watermark: {
            read: () => openedStore.meta(pluginAssetsKey),
            write: (value) => openedStore.setMeta(pluginAssetsKey, value)
        },
        log
    });
    const copyPlugins = (): void => {
        if (held.policy().mode === "nothing" || !backgroundAllowed()) {
            return;
        }
        void pluginAssets?.run();
    };
    // What a connection that stops being metered — or a person who allows it — starts again at once,
    // rather than at the next tick of three timers.
    resumeBackground = () => {
        consider();
        copyPlugins();
        gateway?.askAgain();
    };
    setTimeout(copyPlugins, 25_000).unref?.();
    copyingPlugins = setInterval(copyPlugins, 5 * 60_000);
    copyingPlugins.unref?.();
    log.info(
        { account: account.email, dir, ms: Date.now() - openingAt, sinceLaunchMs: sinceLaunch() },
        "opened the local copy"
    );
}

/**
 * Closes the open copy, in the order the parts depend on one another, and detaches it from the
 * origin. Nothing on disk is touched. Answers with the database's last checkpoint, which is the one
 * step that cannot finish synchronously; `will-quit` holds the quit for it.
 */
function closeCopy(): Promise<void> | undefined {
    // The denominator belongs to the account whose copy this was.
    pushTotal = undefined;
    resumeBackground = undefined;
    origin?.detachCopy();
    clearInterval(backfilling);
    clearInterval(copyingPlugins);
    backfilling = undefined;
    copyingPlugins = undefined;
    backfill?.stop("The copy was closed.");
    courier?.stop();
    outbox?.close();
    // Anything typed in the last few seconds, before the copy goes. The debounce that keeps a
    // burst of keystrokes from being a burst of writes is exactly what would lose them here.
    documents?.flush();
    gateway?.close();
    store?.close();
    const closing = database?.close();
    store = undefined;
    documents = undefined;
    database = undefined;
    projection = undefined;
    model = undefined;
    search = undefined;
    snapshots = undefined;
    gateway = undefined;
    outbox = undefined;
    offlineContainers = undefined;
    courier = undefined;
    backfill = undefined;
    pluginAssets = undefined;
    copyAccount = undefined;
    return closing;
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
    // A gateway is not a setting like the others: it is the machine the password is handed to. Moving
    // it without a new password to go with it would spend the one on file on a server it was never
    // typed for, so the password does not follow the gateway — it is forgotten and asked for again.
    // The page cannot read the password (`status()` only ever says whether one is held), but until
    // this line it could choose where the tunnel offered it (security audit 2026-09-07, M6).
    const moving = settings.gateway !== current.gateway;
    const carried = moving && (password === undefined || password === "") ? null : password;
    return session.setVpn(settings, carried);
}

/**
 * What the first-run page knows: the build's defaults, and — while the saved server is one this app
 * refuses — why the page is showing at all, with the same address over https already in the field.
 *
 * A plaintext address saved before `note:configure` refused them is never loaded, updated from or
 * dialled (`Session.serverUrl`). Somebody who was using the app yesterday is owed a sentence saying so
 * rather than a first-run page that looks as though their settings were lost.
 */
function setupDefaults(held: Session): () => SetupDefaults {
    return () => {
        const built = buildDefaults();
        const refused = held.refusedServerUrl();
        if (!refused) {
            return built;
        }
        let secure: string | undefined;
        try {
            const url = new URL(refused);
            url.protocol = "https:";
            secure = url.origin;
        } catch {
            secure = undefined;
        }
        return {
            ...built,
            ...(secure && { url: secure }),
            notice:
                `This app was connected to ${refused} over plain http, which anyone on the network could ` +
                `rewrite, and it loads its interface, plugins and updates from that server. Enter an https ` +
                `address to continue.`
        };
    };
}

export async function configure(value: unknown, asking?: unknown): Promise<{ ok: boolean; message?: string }> {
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

    // Plaintext is refused unless the server is on this machine. An address anything on the path
    // can rewrite is an address that can replace the application, because the shell, the plugins
    // and the installer all come from it — and the update is downloaded and installed without
    // anybody watching (ADR 0101). The development instance is `http://localhost:4242`, which is
    // why loopback stays allowed and why this is not simply "https only".
    if (plaintextRefused(url)) {
        return { ok: false, message: "A Note server has to be reached over https." };
    }

    // Moving an app that already has a server is asked about first, and asked outside the page.
    // The shell never calls `configure`; the first-run page does, and only ever when there is no
    // server to change. So a request to move an app that has one did not come from the person
    // using it, and the dialog is what tells them so.
    const configured = session?.serverUrl();
    if (configured && configured !== url.origin) {
        if (!(await host.confirmServerChange(configured, url.origin, asking))) {
            log.warn({ from: configured, to: url.origin }, "a server change was refused at the dialog");
            return { ok: false, message: "The app is still connected to its original server." };
        }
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
        // Including the generation a database that would not open left beside the live one
        // (ADR 0041), which is the previous instance's rows kept against a bug of ours.
        database?.forgetSetAside();
        /*
         * **And the queue**, which is the one piece of the old copy that does something by itself.
         * The courier posts whatever is waiting to whichever server is configured when it drains,
         * so a message written offline for one instance would be sent to the next one's plugin RPC
         * under whatever account answers there (audit L16).
         */
        outbox?.clear();
        // The other accounts' copies, for the same reason and one worse: the copy is keyed by
        // account, not by server, so the next time one of those people signs in here their old
        // instance's rows would be opened as this instance's copy.
        removeOtherCopies(host.userData);
    }
    // The server may have moved to or from somewhere the VPN is needed for, and the tunnel's
    // list of what it may dial is built from the address that was just saved.
    await vpn?.refresh();
    await shellSource?.refresh();
    // The window is showing the setup page; the shell is a navigation away, on the same origin. So
    // is every other window still on it — one opened before the question was answered is asking
    // a question that no longer exists.
    if (running) {
        await host.showShell(running.url, asking);
    }
    return { ok: true };
}

/**
 * The VPN (ADR 0048).
 *
 * Called with nothing it reports the settings and what the tunnel is doing; called with settings
 * it saves them and applies them at once. The password only ever goes in: `status()` reports
 * whether one is held, never what it is, because the page it would be reported to is the page
 * plugin code runs in.
 */
export async function vpnCommand(value: unknown): Promise<unknown> {
    if (value && typeof value === "object") {
        const saved = saveVpn(value as Record<string, unknown>);
        if (!saved.ok) {
            return { ...vpn?.status(), error: saved.message };
        }
        await vpn?.reconsider();
    }
    return vpn?.status();
}

/**
 * Writing the copy out, reading it back, and pushing it into a fresh installation (ADR 0045).
 *
 * All three ask the operating system for a directory rather than taking a path from the page: a
 * renderer that could name a filesystem path is a renderer that can write anywhere this process
 * can, and the shell has no business knowing where anything is.
 */
export async function survival(command: unknown): Promise<unknown> {
    if (!snapshots || !store) {
        return { ok: false, message: "This machine keeps no copy to work with." };
    }
    const request = (command ?? {}) as { action?: string; rootId?: string };

    if (request.action === "check") {
        return { ok: true, check: await snapshots.check() };
    }

    if (request.action === "snapshot") {
        const chosen = await host.chooseDirectory("snapshot");
        if (!chosen) {
            return { ok: true, cancelled: true };
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        return { ok: true, snapshot: await snapshots.write(join(chosen, `note-snapshot-${stamp}`)) };
    }

    if (request.action === "restore") {
        const chosen = await host.chooseDirectory("restore");
        if (!chosen) {
            return { ok: true, cancelled: true };
        }
        const token = gateway?.token;
        const server = session?.serverUrl();
        if (!token || !server || !request.rootId) {
            // The shell knows which root it is signed into; this process does not, and guessing
            // would put somebody's whole instance in the wrong place.
            return { ok: false, message: "Sign in to the server you are restoring into first." };
        }
        /*
         * A folder that is not a snapshot is refused, in a sentence.
         *
         * "Restore this" on the wrong directory is a likely mistake — the parent of the one that
         * was meant, most often — and reading one is three files that must all be there. Left to
         * throw, the renderer's own catch reported it as "The desktop app did not answer", which
         * names neither what happened nor what to do about it.
         */
        let read: ReturnType<typeof Snapshots.read>;
        try {
            read = Snapshots.read(chosen);
        } catch (error) {
            log.warn({ err: error, directory: chosen }, "that folder could not be read");
            return {
                ok: false,
                // A snapshot this app is too old to read already says so in words; anything else
                // is a folder that is not one, and the useful answer is which folder to pick.
                message:
                    error instanceof UnreadableSnapshot
                        ? error.message
                        : "That folder is not a snapshot. Choose the one a snapshot was written into."
            };
        }
        /*
         * The documents, into this machine's peer, **before** anything is pushed (ADR 0045).
         *
         * `onRestored` below hands each container to the peer and the peer sends what the server
         * is missing — so what is not in the peer is not restored. On the machine that wrote the
         * snapshot everything already is; on a machine that has only the directory — a
         * reinstall, a new laptop, an external drive, which is the case this whole feature is
         * for — this is the only thing that puts it there. Without it a restore reported every
         * container created and every document lost, and said nothing about it.
         */
        const absorbed = snapshots.absorb(chosen);
        restoring = { created: 0, skipped: 0, files: 0, inherited: 0, failed: [], total: read.containers.length };
        const progress = await restore({
            serverUrl: server,
            token,
            containers: read.containers,
            blobs: read.blobs,
            account: read.account,
            rootId: request.rootId,
            log,
            // Every container that now exists gets its document pushed by the ordinary peer
            // machinery: subscribe, be told what the server has, send the difference (ADR 0042).
            onRestored: (containerId) => gateway?.adopt(containerId),
            // Read back off the `note:offline` answer the settings panel already polls, so a push
            // that takes an hour is visibly a thing that is happening. A bridge method would have
            // cost a raised `nativeContract`, which is a new installer for everybody.
            onProgress: (current) => {
                restoring = { ...current };
            }
        });
        restoring = undefined;
        return {
            ok: true,
            restore: {
                ...progress,
                documents: absorbed.documents,
                damaged: [...read.damaged, ...absorbed.unreadable]
            }
        };
    }

    return { ok: false, message: "Unknown request." };
}

export async function outboxCommand(command: unknown): Promise<unknown> {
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
    return { ok: true, items: outbox.visible(), count: outbox.count() };
}

/**
 * What the copy holds by container type (ADR 0163), at most once every half minute.
 *
 * The settings panel polls `note:offline` every two seconds, so this is held for half a minute at
 * a time: a breakdown that old is as true as a storage figure needs to be. Keyed by the store, so
 * a change of account never shows the last account's numbers.
 *
 * Both halves of it used to be a pass over everything — a scan of the store, and then the id of
 * every container in the copy sent into PGlite as one array — which is tens of milliseconds on a
 * small copy and seconds of the main process on the large one this is for. The store now keeps
 * its sums as the rows arrive (`LocalStore.held`), and the types below are asked for once each.
 */
let measured: { store: LocalStore; at: number; report: LocalStorageReport } | undefined;
let measuring: Promise<LocalStorageReport | undefined> | undefined;
/**
 * What type each container is, remembered between measurements.
 *
 * A container's type is fixed when it is made, so this is a fact that cannot go stale — and
 * without it every measurement sent **every container id in the copy** into PGlite as one array
 * parameter, twice a minute for as long as the panel was open. Ids it has no answer for are asked
 * about again: that is a copy mid-walk, and the index learning the row later is the ordinary case.
 * Keyed by the store so a change of account starts again.
 */
let typeOf: { store: LocalStore; types: Map<string, string> } | undefined;
const measureStorage = (): Promise<LocalStorageReport | undefined> => {
    const current = store;
    if (!current) {
        return Promise.resolve(undefined);
    }
    if (measured?.store === current && Date.now() - measured.at < 30_000) {
        return Promise.resolve(measured.report);
    }
    measuring ??= (async () => {
        try {
            const held = current.held();
            if (typeOf?.store !== current) {
                typeOf = { store: current, types: new Map() };
            }
            const known = typeOf.types;
            const asking = held.containers.map((container) => container.containerId).filter((id) => !known.has(id));
            if (database && asking.length > 0) {
                const rows = await database.query<{ id: string; type: string }>(
                    "select id::text as id, type from container where id = any($1::uuid[])",
                    [asking]
                );
                for (const row of rows) {
                    known.set(row.id, row.type);
                }
            }
            const report = byType(held, known);
            measured = { store: current, at: Date.now(), report };
            return report;
        } catch (error) {
            // Absent, which the panel says as "cannot say" — never a breakdown of zeroes.
            log.warn({ err: error }, "could not break the local copy down by type");
            return undefined;
        } finally {
            measuring = undefined;
        }
    })();
    return measuring;
};

export async function offline(next: unknown): Promise<unknown> {
    // The metered switch travels on the same call, on its own: `{ meteredSync: true }` changes it and
    // nothing else (ADR 0211). A shell only offers it when the answer below carries `metered`.
    if (next && typeof next === "object" && "meteredSync" in next && !("mode" in next)) {
        const allowed = (next as { meteredSync?: unknown }).meteredSync === true;
        const was = backgroundAllowed();
        session?.setMeteredSync(allowed);
        host.broadcast("note:offline-changed");
        if (!was && backgroundAllowed()) {
            resumeBackground?.();
        } else if (was && !backgroundAllowed()) {
            backfill?.stop("The connection is metered, so it stopped where it was.");
        }
        applyAway();
    } else if (next !== undefined) {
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
        if (policy.mode === "all" && backgroundAllowed()) {
            backfill?.start();
            // And the files, which are the socket's half of the same immediacy (ADR 0103). The
            // listings arrive with the rows, and the rows are asked for once per connection — so
            // a copy switched on mid-connection has to ask again or wait for a reconnection that
            // may be days away.
            gateway?.askAgain();
        } else {
            backfill?.stop("The setting changed, so it stopped where it was.");
        }
        // The plugins' code follows the same immediacy, in both directions: turning the copy on
        // starts fetching it now rather than in five minutes, and turning it off has already
        // thrown it away with everything else.
        if (policy.mode !== "nothing" && backgroundAllowed()) {
            void pluginAssets?.run();
        }
    }
    return {
        ok: true,
        policy: session?.policy() ?? null,
        // Reported so the settings dialog can show what the setting has actually cost.
        usage: store?.size() ?? { bytes: 0, rows: 0 },
        available: sealer !== undefined,
        // Whose copy is open, and how many other accounts keep one here (ADR 0112).
        account: copyAccount ?? null,
        others: otherCopies(host.userData),
        // What the copy is doing about it, so "Everything" is visibly a thing that happens
        // rather than a checkbox that goes quiet.
        backfill: backfill ? withTotal(backfill.progress(), backfill.completedAt()) : null,
        // And the plugins' own code, which is the half that decides whether what was copied can
        // be *opened* with no server (ADR 0102).
        plugins: pluginAssets ? pluginAssets.progress() : null,
        // A restore in flight, if there is one. A field added to an IPC answer after 1.0.0 is
        // optional for ever — an older shell simply does not draw it (CLAUDE.md, "Releasing") —
        // and the fields here are 1.0.0's own, which every shell that can load at all expects.
        restore: restoring ? { ...restoring } : null,
        // The files, which are a different question from the rows (ADR 0103): a copy holding
        // every container and none of their images is one that looks finished and cannot draw a
        // thing. Absent in an app older than the field, and the panel says so rather than zero.
        files: blobCopy?.progress(),
        // And the *other* code check: the shell's own. It is reported here rather than through
        // `note:info`, which is asked once, because this is the answer a panel polls — and where
        // the shell comes from is a thing that moves during a launch, not a fact about it.
        shell: shellSource?.report() ?? null,
        // What that copy holds by container type (ADR 0163), for Settings → Storage. Absent when it
        // could not be measured, which the panel says rather than drawing zeroes.
        storage: await measureStorage(),
        // Whether background copying may use a metered connection, and whether this one is (ADR 0211).
        // `now` is null where the platform cannot say. Absent in an app older than the switch, and a
        // shell that finds it absent does not offer it.
        metered: { allowed: session?.meteredSync() === true, now: metered, paused: !backgroundAllowed() }
    };
}

/**
 * Which of a plugin's actions may be queued, from the registry the local copy is holding.
 *
 * Read out of the cached `/api/plugins/runtime` answer rather than from a list here, because it is
 * the plugin's declaration and this process must not have an opinion about it. No cached registry
 * means no deferring — which is right: a machine that has never reached the server has nothing to
 * send.
 *
 * The runtime view, and not the administrative `/api/plugins`, which is what this read until 1.0.0:
 * that route answers 403 to a member, so their copy never held it and nothing they did was ever
 * deferrable (ADR 0102). Both carry `deferrable`; only one of them is theirs to read.
 */
function deferrableActions(pluginId: string): string[] {
    const cached = store?.get(url("pluginRuntime"));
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
