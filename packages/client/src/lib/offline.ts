import { logger } from "@/lib/logger";
import { ref, type Ref } from "vue";

/**
 * How much of the instance this machine keeps (ADR 0041).
 *
 * A desktop-only setting, and the only one in the product that is: it is about *this* installation's
 * disk, so it belongs to the machine rather than to the account, and a browser has nothing to answer.
 * The section in the settings dialog is not rendered at all outside the desktop app.
 *
 * The main process is the authority — it owns the store and does the evicting — so this module is a
 * thin reactive mirror of what it says rather than a second copy of the policy.
 */

export type OfflinePolicy =
    | { mode: "nothing" }
    | { mode: "recent"; limitBytes: number }
    | { mode: "all" };

/**
 * How the walk behind "Everything" is getting on (ADR 0041).
 *
 * Polled rather than pushed: reporting it live would need a bridge method, and a bridge method is a
 * raised `nativeContract` — a new installer for every desktop client — to save a poll while one
 * panel is open.
 */
export interface BackfillProgress {
    state: "idle" | "running" | "waiting" | "done" | "failed";
    /** Containers finished, and containers known about: the two halves of the bar. */
    containers: number;
    discovered: number;
    requests: number;
    skipped: number;
    bytes: number;
    startedAt?: string;
    finishedAt?: string;
    completedAt?: string;
    /** When a `waiting` pass expects to move again, so the panel counts down rather than sits there. */
    resumesAt?: string;
    /** What it is waiting for, or why it stopped. Never absent when the state is not `running`. */
    message?: string;
    /**
     * Which kind of work a running pass is doing. Absent from an app older than this field.
     *
     * The first pass on a machine walks the whole instance; every pass after it reads a change feed
     * and is usually over in a second (ADR 0125). Both say `running` with the same numbers ticking,
     * and only this tells them apart — which is the difference between "this is taking a long time"
     * and "this is the one that takes a long time".
     */
    phase?: "registry" | "changes" | "walking" | "shares";
    /** The container being copied at this moment, when the app is new enough to say. */
    current?: { id: string; title?: string };
}

/**
 * How much of the plugins' own code is on this machine (ADR 0105).
 *
 * A separate number from the walk's, because it answers a different question. The walk says how much
 * of the *content* is here; this says whether what is here can be **opened** — a plugin's bundle is
 * loaded in pieces as the browser needs them, so without a deliberate copy a container whose plugin
 * has never drawn that particular chunk fails to load with no server.
 */
export interface PluginCopyProgress {
    /** `unknown` means nobody has looked yet, which is not the same as nothing to do. */
    state: "unknown" | "copying" | "complete" | "incomplete";
    total: number;
    held: number;
    /** Plugins whose manifest names no files, so nothing can be promised about the rest of them. */
    undeclared: number;
    bytes: number;
    checkedAt?: string;
    message?: string;
    /** What the pass is doing, as against how this machine stands. Absent from an older app. */
    phase?: "asking" | "comparing" | "fetching" | "pruning";
    /** How many bundles the pass asked about, and how many of them had moved (ADR 0131). */
    checked?: { plugins: number; moved: number };
    /** The plugin being fetched at this moment. */
    current?: { id: string; name: string; done: number; total: number };
    /** One row per plugin: what it is made of, and how much of it is here. */
    bundles?: PluginCopyBundle[];
}

/** One plugin's bundle, as this machine's copy of it stands. */
export interface PluginCopyBundle {
    id: string;
    name: string;
    files: number;
    held: number;
    declared: boolean;
}

/**
 * Where the shell itself comes from, which is the other half of the code check (ADR 0039).
 *
 * The plugin copy has said how much of the plugins' code is here since ADR 0105. This says the same
 * about the code that draws the window — a launch either confirmed that the cache is the build the
 * server is serving, or fetched it, or could not ask and is running what it had.
 *
 * Optional on {@link OfflineState}, because it was added after 1.0.0: an app that does not answer it
 * is not an app whose shell is missing, it is one that cannot say (CLAUDE.md, "Releasing").
 */
export interface ShellReport {
    source: "server" | "cache" | "bundled" | "development";
    /** The build the server declared, if it declared one. */
    build?: string;
    /** Whether this machine's copy was confirmed to be that build — the launch's cheap path. */
    trusted: boolean;
    checkedAt?: string;
    /** What this machine holds for this server. */
    cached: { files: number; bytes: number };
    /** Set when the server's shell needs a newer installer than this one. */
    refused?: { needs: number; have: number };
    /** Files answered this launch, by where they came from. The evidence under `source`. */
    served: { cache: number; server: number; bundled: number };
    message?: string;
}

export interface OfflineState {
    policy: OfflinePolicy;
    /** What the copy costs on this machine right now. */
    usage: { bytes: number; rows: number };
    /** Null where this installation keeps nothing, so there is no walk to report on. */
    backfill: BackfillProgress | null;
    /** Null where nothing has looked at the plugins' code yet. */
    plugins: PluginCopyProgress | null;
    /**
     * False when the operating system offers no keyring to hold the store's key. There is then no
     * local copy at all, deliberately: an unencrypted one would be a silent downgrade of the thing
     * being asked for.
     */
    available: boolean;
    /**
     * Whose copy this is (ADR 0112). A copy is kept per account and opens only for the account it
     * belongs to; null while nobody is signed in.
     */
    account: { id: string; email: string } | null;
    /** How many other accounts keep a copy on this machine. Those are kept, and closed. */
    others: number;
    /**
     * A restore in flight, or null when there is none (ADR 0120).
     *
     * The push is one IPC call that may run for an hour, so what it has done so far is read off this
     * answer — the one the panel already polls — rather than pushed over a bridge method nobody's
     * installed app would have.
     */
    restore: RestoreProgress | null;
    /**
     * The files this connection has brought down, or absent in an app older than the field (ADR 0140).
     *
     * A separate number from `backfill`'s on purpose. That one counts containers; this counts the
     * bytes inside them, which arrive on the socket, from a different queue, and finish later. A copy
     * whose rows are all here and whose images are not is exactly the state that used to be
     * indistinguishable from a finished one — every container opening, every picture a 503.
     */
    files?: { copied: number; bytes: number; waiting: number };

    /**
     * What this launch did about the shell's own code, or absent in an app older than the field.
     *
     * Not `null` for "nothing to report": there is always something to report about where the window
     * came from, so an absence here means the app could not say and the panel says exactly that.
     */
    shell?: ShellReport;
}

/** One thing waiting to be sent (ADR 0043). */
export interface OutboxItem {
    id: string;
    /**
     * What it is, in the words of whoever queued it: "New document", "Rename", "Message".
     *
     * It has been in the queue's own table since the outbox was written and did not reach the window
     * until 2026-09-06 — the main process sent the whole row and this type named a field called
     * `action` that no row has ever had, so every line in the panel began with `undefined`.
     */
    label: string;
    containerId: string;
    /** The request that will be made. A queue of calls says what it will do by naming them. */
    method: string;
    path: string;
    state: "waiting" | "sending" | "failed";
    attempts: number;
    /** When the person pressed Send. What goes out later carries the time it went, not this one. */
    queuedAt: number;
    failure?: string;
}

interface Bridge {
    desktop?: boolean;
    /**
     * A union rather than `Partial<OfflineState>`, which is what it was while an app older than a
     * field could answer without it. **1.0.0 is the floor** (ADR 0130): the shell declares a native
     * contract every 0.x app is refused by, so an app that answers this at all answers it whole, and
     * the panel reads the numbers instead of guarding each one.
     */
    offline?: (
        policy?: OfflinePolicy
    ) => Promise<({ ok: true } & OfflineState) | { ok: false; message?: string }>;
    outbox?: (command?: { action: string; id?: string }) => Promise<{
        ok: boolean;
        message?: string;
        items?: OutboxItem[];
        count?: { waiting: number; failed: number };
    }>;
    onOutboxChanged?: (listener: () => void) => () => void;
    survival?: (command: { action: string; rootId?: string }) => Promise<SurvivalAnswer>;
}

/** What {@link runSurvival} answers with: one of these fields, depending on what was asked. */
export interface SurvivalAnswer {
    ok: boolean;
    message?: string;
    cancelled?: boolean;
    snapshot?: { directory: string; containers: number; documents: number; blobs?: number; bytes: number };
    check?: { checked: number; unreadable: string[]; documents: number; brokenDocuments: string[] };
    restore?: RestoreProgress & { documents: number; damaged: string[] };
}

/**
 * A restore, as it goes (ADR 0120). The same shape the main process declares in `sync/restore.ts`,
 * field for field.
 */
export interface RestoreProgress {
    created: number;
    skipped: number;
    /** Files uploaded — the ones the copy held bytes for. */
    files: number;
    /** How many of the containers pushed were somebody else's on the old server (ADR 0116). */
    inherited: number;
    failed: { id: string; reason: string }[];
    total: number;
    /** When the server's write budget refills, while the push is waiting for it. */
    waitingUntil?: string;
    /** The container being pushed at this moment, when the app is new enough to say. */
    current?: { id: string; title?: string; step: "container" | "files" };
}

const bridge = (): Bridge | undefined => (globalThis as { note?: Bridge }).note;

/** Whether this shell is running somewhere that can keep a copy at all. */
export function offlineSupported(): boolean {
    return bridge()?.desktop === true && typeof bridge()?.offline === "function";
}

export const offlineState: Ref<OfflineState | undefined> = ref(undefined);
export const offlineBusy: Ref<boolean> = ref(false);

export async function loadOfflineState(): Promise<void> {
    if (!offlineSupported()) {
        return;
    }
    await apply(undefined);
}

export async function setOfflinePolicy(policy: OfflinePolicy): Promise<string | undefined> {
    if (!offlineSupported()) {
        return "This is only a setting in the desktop app.";
    }
    return apply(policy);
}

async function apply(policy: OfflinePolicy | undefined): Promise<string | undefined> {
    offlineBusy.value = true;
    try {
        const answer = await bridge()!.offline!(policy);
        if (!answer.ok) {
            return answer.message ?? "That setting could not be applied.";
        }
        offlineState.value = {
            policy: answer.policy,
            usage: answer.usage,
            available: answer.available,
            backfill: answer.backfill,
            plugins: answer.plugins,
            account: answer.account,
            others: answer.others,
            restore: answer.restore,
            // Copied across only when the app sent one, which is what makes its absence mean "this
            // app cannot say" rather than "there is nothing to say". Listing the fields by hand is
            // deliberate — the answer comes from another process — and it is also how this went
            // wrong once already: a field added to the IPC answer and to the type, and not to this
            // literal, reached the panel as `undefined` and drew the older-app sentence on an app
            // that had just sent it.
            ...(answer.shell && { shell: answer.shell })
        };
        return undefined;
    } catch (error) {
        logger.warn("the offline setting could not be read", error);
        return "The desktop app did not answer.";
    } finally {
        offlineBusy.value = false;
    }
}

/**
 * What is waiting to be sent.
 *
 * Kept in the shell rather than only in the app because a queue nobody can see is how a message is
 * lost for a week: the person pressed Send, was told it was waiting, and then had no way to find out
 * whether it ever went.
 */
export const outboxItems: Ref<OutboxItem[]> = ref([]);
export const outboxCount: Ref<{ waiting: number; failed: number }> = ref({ waiting: 0, failed: 0 });

export async function loadOutbox(command?: { action: string; id?: string }): Promise<void> {
    const outbox = bridge()?.outbox;
    if (!outbox) {
        return;
    }
    const answer = await outbox(command);
    outboxItems.value = answer.items ?? [];
    outboxCount.value = answer.count ?? { waiting: 0, failed: 0 };
}

/**
 * Follows the local copy from **outside** the settings dialog (ADR 0124).
 *
 * The copy's progress existed only inside Settings → Offline, which meant a walk making a hundred
 * thousand requests was invisible to anyone not looking at that one tab — and the one line the app did
 * show, "Nothing is waiting to be sent", is about the *outbox*: a true answer to a question nobody was
 * asking. So the shell polls it slowly, always, and the rail says what is happening.
 *
 * Slowly on purpose: this is a background copy and a number that moves once every ten seconds is
 * enough to say "something is happening". The settings panel keeps its own two-second poll for the
 * bar, which is where a number worth watching belongs.
 */
export function watchCopy(): () => void {
    if (!offlineSupported()) {
        return () => {};
    }
    void loadOfflineState();
    const timer = setInterval(() => void loadOfflineState(), 10_000);
    return () => clearInterval(timer);
}

/** Follows the queue while a view is showing it; returns the unsubscribe. */
export function watchOutbox(): () => void {
    void loadOutbox();
    return bridge()?.onOutboxChanged?.(() => void loadOutbox()) ?? (() => {});
}

/**
 * Writing the copy out, checking it, or restoring it into a fresh installation (ADR 0045).
 *
 * The directory is chosen by the operating system, not named here: a page that could name a
 * filesystem path could write anywhere the app can.
 */
export async function runSurvival(command: { action: string; rootId?: string }): Promise<SurvivalAnswer> {
    const survival = bridge()?.survival;
    if (!survival) {
        return { ok: false, message: "This is only available in the desktop app." };
    }
    try {
        return await survival(command);
    } catch (error) {
        logger.warn("the desktop app could not do that", error);
        return { ok: false, message: "The desktop app did not answer." };
    }
}

const units = ["B", "kB", "MB", "GB", "TB"];

/** Sizes as a person reads them. Decimal, because that is what disks and downloads are sold in. */
export function formatBytes(bytes: number): string {
    let value = bytes;
    let unit = 0;
    while (value >= 1000 && unit < units.length - 1) {
        value /= 1000;
        unit += 1;
    }
    return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/**
 * Where a pass stands, as one word.
 *
 * `BackfillProgress.state` is nearly this and not quite, and the gap is what somebody watching the
 * panel actually complained about. Two of its five values cover more than one situation:
 *
 * - **`running` covers a pass that has not begun.** `Backfill.start` reports `running` with every
 *   counter at zero and no `phase` — nothing has been asked of the server yet — and every line the
 *   panel drew was written for a pass that is already moving. So the moment after somebody chooses
 *   "Everything" they see a heading, "0 copied", no bar, and no sentence, which is indistinguishable
 *   from a setting that did nothing at all.
 * - **`idle` covers a machine that has never copied and one that stopped half way.** The first has
 *   nothing to say and the second has a reason, and telling them apart is `finishedAt`.
 */
export type CopyStage = "never" | "starting" | "copying" | "waiting" | "done" | "stopped" | "failed";

/** What the panel draws for one pass: a word, a sentence, and whether there is a bar to draw at all. */
export interface CopyStatus {
    stage: CopyStage;
    /**
     * Whether anything is moving. The bar is drawn only when it is — a bar at 100% is a picture of a
     * copy that is *still going* and has nearly finished, which is exactly the wrong thing to leave on
     * screen for one that has finished. The finished state is a sentence.
     */
    moving: boolean;
    /** For the corner of the header, where the counts go while there are counts. */
    label: string;
    /** The sentence, always present, whatever the stage. */
    headline: string;
    /** What it is doing at this moment, or what it did — when there is anything to add. */
    detail?: string;
}

const phaseWords: Record<NonNullable<BackfillProgress["phase"]>, string> = {
    registry: "Copying the plugin registry.",
    changes: "Reading what has changed since the last pass.",
    walking: "Walking the tree — this is the first pass on this machine, and it copies everything.",
    shares: "Copying a folder somebody has just shared."
};

function stageOf(progress: BackfillProgress): CopyStage {
    switch (progress.state) {
        case "failed":
            return "failed";
        case "waiting":
            return "waiting";
        case "done":
            return "done";
        case "idle":
            // A pass that ended without finishing left a `finishedAt` and usually a reason; one that
            // has never run left neither.
            return progress.finishedAt ? "stopped" : "never";
        case "running":
            // Nothing discovered and nothing copied is a pass in the seconds before its first answer
            // comes back. It is a real state, it lasts as long as a round trip to the server, and it
            // is the one somebody is looking at when they have just switched this on.
            return progress.discovered === 0 && progress.containers === 0 ? "starting" : "copying";
    }
}

/**
 * The panel's whole account of one pass (ADR 0041), in words rather than in a bar.
 *
 * Here rather than in the component because these are the sentences, and the sentences are the
 * feature: "a full progress bar" was the entire report a finished copy gave, which says *nearly done*
 * to anybody who has not been told to read it as *done*. A function can be tested against a state; a
 * template cannot.
 *
 * `now` is passed in so the countdown a waiting pass shows is a subtraction rather than a clock read
 * — the same reason `desktop/survival` takes one.
 */
export function describeCopy(progress: BackfillProgress | undefined, now: number = Date.now()): CopyStatus | undefined {
    if (!progress) {
        return undefined;
    }
    const stage = stageOf(progress);
    const copied = `${progress.containers} ${progress.containers === 1 ? "container" : "containers"}`;
    const size = progress.bytes > 0 ? `, ${formatBytes(progress.bytes)}` : "";

    switch (stage) {
        case "never":
            return {
                stage,
                moving: false,
                label: "not started",
                headline: "Nothing has been copied yet.",
                detail: "A pass starts when the app has a signed-in window, and then every few hours."
            };
        case "starting":
            return {
                stage,
                moving: true,
                label: "starting…",
                // Said out loud, because the first thing a pass does is ask a question and wait for
                // the answer, and a panel that says nothing during it reads as a panel that is broken.
                headline: "Starting — asking the server what this account can read.",
                ...(progress.phase && { detail: phaseWords[progress.phase] })
            };
        case "copying": {
            const at = progress.current?.title ? ` Now at “${progress.current.title}”.` : "";
            return {
                stage,
                moving: true,
                label: "copying",
                headline: "Copying from the server.",
                ...(progress.phase && { detail: `${phaseWords[progress.phase]}${at}` })
            };
        }
        case "waiting": {
            const seconds = progress.resumesAt
                ? Math.max(0, Math.round((Date.parse(progress.resumesAt) - now) / 1000))
                : undefined;
            return {
                stage,
                moving: true,
                label: "waiting",
                headline: progress.message ?? "Waiting for the server's rate limit.",
                ...(seconds !== undefined && { detail: `Resuming in ${seconds}s.` })
            };
        }
        case "done": {
            // What the pass did, not what the machine holds — the usage line above already says that,
            // and after an incremental pass the two are wildly different numbers.
            const did = progress.containers === 0 ? "Nothing had changed." : `${copied}${size} arrived.`;
            const at = progress.finishedAt ? ` at ${new Date(progress.finishedAt).toLocaleTimeString()}` : "";
            return {
                stage,
                moving: false,
                label: "up to date",
                headline: "Finished — everything this account can read is on this machine.",
                detail: `${did} Last checked${at}; it checks again when the app starts, and every few hours.`
            };
        }
        case "stopped":
            return {
                stage,
                moving: false,
                label: "stopped",
                headline: progress.message ?? "Stopped part way. It carries on from here next time.",
                ...(progress.containers > 0 && { detail: `${copied}${size} arrived before it stopped.` })
            };
        case "failed":
            return {
                stage,
                moving: false,
                label: "failed",
                headline: progress.message ?? "The last pass could not finish.",
                detail: "It is tried again when the app starts, and every few hours."
            };
    }
}
