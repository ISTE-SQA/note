import { CONTENTS_LIMIT } from "@note/protocol";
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

export type OfflinePolicy = { mode: "nothing" } | { mode: "recent"; limitBytes: number } | { mode: "all" };

/**
 * How the walk behind "Everything" is getting on (ADR 0041).
 *
 * Polled rather than pushed: reporting it live would need a bridge method, and a bridge method is a
 * raised `nativeContract` — a new installer for every desktop client — to save a poll while one
 * panel is open.
 */
export interface BackfillProgress {
    state: "idle" | "running" | "waiting" | "done" | "failed";
    /** Containers this pass has finished with — the numerator. */
    containers: number;
    /**
     * Containers it has heard of. **Not a denominator**: on a first copy it is the same number as
     * {@link containers}, which is why a bar built on it read `10111 of 10111` while still fetching.
     */
    discovered: number;
    /**
     * **How many containers this account can read** — the denominator, from the server.
     *
     * The count of `readableSet`, which `firstCopy` materialises anyway to take a page from it, so it
     * is free and it is the size of the whole job rather than of the part already done. It reaches
     * the panel from whichever half of the copy heard it first (the walk's route, or the push's
     * frames); the app reconciles them so this is one number.
     *
     * **Absent means the app or the server is older than the field**, and absent is not zero: a copy
     * whose size is unknown must not draw as a copy of nothing.
     */
    total?: number;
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
     * and is usually over in a second (ADR 0103). Both say `running` with the same numbers ticking,
     * and only this tells them apart — which is the difference between "this is taking a long time"
     * and "this is the one that takes a long time".
     */
    phase?: "registry" | "changes" | "walking" | "bodies" | "shares";
    /** The container being copied at this moment, when the app is new enough to say. */
    current?: { id: string; title?: string };
}

/**
 * How much of the plugins' own code is on this machine (ADR 0102).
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
    /** How many bundles the pass asked about, and how many of them had moved (ADR 0102). */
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
 * Where the shell itself comes from, which is the other half of the code check (ADR 0002).
 *
 * The plugin copy has said how much of the plugins' code is here since ADR 0102. This says the same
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
     * A restore in flight, or null when there is none (ADR 0045).
     *
     * The push is one IPC call that may run for an hour, so what it has done so far is read off this
     * answer — the one the panel already polls — rather than pushed over a bridge method nobody's
     * installed app would have.
     */
    restore: RestoreProgress | null;
    /**
     * The files this connection has brought down, or absent in an app older than the field (ADR 0103).
     *
     * A separate number from `backfill`'s on purpose. That one counts containers; this counts the
     * bytes inside them, which arrive on the socket, from a different queue, and finish later. A copy
     * whose rows are all here and whose images are not is exactly the state that used to be
     * indistinguishable from a finished one — every container opening, every picture a 503.
     */
    files?: FileCopyProgress;

    /**
     * What this launch did about the shell's own code, or absent in an app older than the field.
     *
     * Not `null` for "nothing to report": there is always something to report about where the window
     * came from, so an absence here means the app could not say and the panel says exactly that.
     */
    shell?: ShellReport;

    /**
     * What the copy holds by container type (ADR 0163), or absent in an app older than the field — in
     * which case the Storage section has `usage` and says it cannot break it down.
     */
    storage?: LocalStorageReport;

    /**
     * Background copying on a metered connection (ADR 0211): whether it is allowed (no, by default),
     * whether this connection is metered (`null` where the platform cannot say), and whether the
     * background work is held back right now. Absent in an app older than the switch.
     */
    metered?: { allowed: boolean; now: boolean | null; paused: boolean };
}

/** The local half of Settings → Storage. The same shape `packages/desktop/src/store/usage.ts` declares. */
export interface LocalStorageReport {
    types: { type: string; containers: number; documentBytes: number; fileBytes: number }[];
    /** Held for containers this machine's index has no row for yet. */
    unplaced: { containers: number; documentBytes: number; fileBytes: number };
    /** Plugin bundles, which draw every container and belong to none. */
    code: { rows: number; bytes: number };
    /** Answers that span containers: listings, the account, the plugin registry. */
    other: { rows: number; bytes: number };
    measuredAt: string;
}

/** One thing waiting to be sent (ADR 0042). */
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
        policy?: OfflinePolicy | { meteredSync: boolean }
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
 * A restore, as it goes (ADR 0045). The same shape the main process declares in `sync/restore.ts`,
 * field for field.
 */
export interface RestoreProgress {
    created: number;
    skipped: number;
    /** Files uploaded — the ones the copy held bytes for. */
    files: number;
    /** How many of the containers pushed were somebody else's on the old server (ADR 0112). */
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

/** Reads the local copy's state from the desktop app into {@link offlineState}. A no-op in a browser. */
export async function loadOfflineState(): Promise<void> {
    if (!offlineSupported()) {
        return;
    }
    await apply(undefined);
}

/**
 * Changes what the desktop app keeps a copy of. Answers `undefined` on success and otherwise the sentence
 * to show — it never throws, including when the app does not answer.
 */
export async function setOfflinePolicy(policy: OfflinePolicy): Promise<string | undefined> {
    if (!offlineSupported()) {
        return "This is only a setting in the desktop app.";
    }
    return apply(policy);
}

/**
 * Whether the copy's background work may use a metered connection (ADR 0211). Only offered where the
 * app answered `metered`, so an older app is never sent a command it would call "not a setting".
 */
export async function setMeteredSync(allowed: boolean): Promise<string | undefined> {
    if (!offlineSupported() || !offlineState.value?.metered) {
        return "This app cannot change that.";
    }
    return apply({ meteredSync: allowed });
}

async function apply(policy: OfflinePolicy | { meteredSync: boolean } | undefined): Promise<string | undefined> {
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
            //
            // **And then it happened again, to `files`.** ADR 0103 added it to the IPC answer and to
            // both types, and not to this literal, so every app reported its file queue and every
            // panel dropped it on the floor here — the "Files: N still to come" line never rendered
            // once, and neither did the bar that replaced it. The warning above was written about
            // `shell` by somebody who had just fixed exactly this, which is as loud as a comment can
            // be. A field is not plumbed through until something *reads it back out* of the state:
            // see `copy-plumbing.test.ts`, which is that check rather than another comment.
            ...(answer.files && { files: answer.files }),
            ...(answer.shell && { shell: answer.shell }),
            // And the breakdown by type (ADR 0163), under the same rule and checked the same way.
            ...(answer.storage && { storage: answer.storage }),
            // And the metered switch (ADR 0211), which a shell offers only when this is here.
            ...(answer.metered && { metered: answer.metered })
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

/**
 * Refreshes {@link outboxItems} and {@link outboxCount} from the desktop app, first applying `command`
 * (retry, discard, …) when one is given. A no-op where there is no outbox.
 */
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
 * Follows the local copy from **outside** the settings dialog (ADR 0103).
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
     * Whether anything is moving. A bar is drawn only when it is — a bar at 100% is a picture of a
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
    /**
     * The two queues, as two bars under the one heading.
     *
     * They were two entries on this panel, and that was the bug in it: the rows finish first and said
     * "Finished — everything this account can read is on this machine" while the files were still
     * arriving underneath, in a separate sentence with no bar and no relation to the one above it.
     * Both halves were accurate and the panel as a whole was not, because completeness is a claim
     * about the pair.
     *
     * Empty while there is nothing with a denominator to draw.
     */
    bars: CopyBar[];
}

/** One queue's bar. Two of them, and neither is the copy on its own. */
export interface CopyBar {
    kind: "containers" | "files";
    label: string;
    /** The count beside the bar — "1204 of 1560", "48 still to come". */
    count: string;
    /** 0–100, or absent when there is no denominator yet and the bar cannot be honest. */
    percent?: number;
    moving: boolean;
}

/**
 * The files half of the copy (ADR 0103), as the main process reports it.
 *
 * **Absent means this app cannot say**, which is not the same as none: a main process older than the
 * file push sends nothing here, and the rule (CLAUDE.md, "Releasing") is that the shell renders that
 * absence as an admission rather than as a zero it made up.
 */
export interface FileCopyProgress {
    copied: number;
    bytes: number;
    waiting: number;
}

const phaseWords: Record<NonNullable<BackfillProgress["phase"]>, string> = {
    registry: "Copying the plugin registry.",
    changes: "Reading what has changed since the last pass.",
    walking: "Taking the list of everything this account can read.",
    // Where a first copy spends its minutes: the text projections, the documents and every byte of
    // every file. It used to run with the row count standing still at its final value throughout.
    bodies: "Copying the contents — documents, text and files.",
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
 * The two bars, or as many of them as there is an honest denominator for.
 *
 * **Only while the thing is moving.** A bar at 100% is a picture of a copy that is nearly done, which
 * is the reason the finished state has always been a sentence here; two bars at 100% are that mistake
 * twice. So a queue that is finished contributes no bar and lets the sentence above speak for it.
 *
 * The containers' denominator is `discovered`, floored at what is already done: a walk that discovers
 * as it goes would otherwise draw over 100% for as long as the two numbers disagree. The files' is
 * simply what has arrived plus what is queued, which is the only total the receiving end can know —
 * the sender never says how many there will be, because it does not know either until this side has
 * said what it is missing.
 */
function barsFor(
    progress: BackfillProgress,
    files: FileCopyProgress | undefined,
    /**
     * The **rows'** own stage, never the combined one.
     *
     * Passing the combined stage put a containers bar at 100% under "the containers are all here,
     * the files are still coming" — the rows were done and the combined stage said `copying` on the
     * files' behalf. Each bar answers to its own queue; that is the whole point of there being two.
     */
    rowsStage: CopyStage
): CopyBar[] {
    const bars: CopyBar[] = [];
    const rowsMoving = rowsStage === "starting" || rowsStage === "copying" || rowsStage === "waiting";
    /*
     * **Both rows stay for the whole sync.** They are what somebody watches to know it is still
     * going; a row that vanishes because a queue happened to drain, or because one half finished
     * before the other, reads as the sync having stopped. Only a *finished* copy draws no bars, and
     * that case returns before this is called.
     */
    if (rowsMoving) {
        /*
         * **`discovered` is not a total.** It is what the pass has heard of — the breadth-first
         * frontier in `walkFrom`, and in the first copy (ADR 0103) literally `all.length`, the same
         * number as `containers`. So `containers of discovered` read `10111 of 10111` at 100% for the
         * whole of a first pass while it was still fetching.
         *
         * A ratio is drawn only when something is genuinely known to be ahead. Otherwise the count is
         * the honest report, and the bar keeps its place without claiming a fraction — the server
         * knows the real total (`readableSet` has it on every page of `firstCopy`) and does not send
         * it, which is the only thing that would make this a percentage.
         */
        /*
         * **`total` when the server said one, and only then a real bar.**
         *
         * `discovered` is the fallback and a poor one — it counts what has been heard of, so on a
         * first copy it equals `containers` and the bar reads `N of N` from the first page. It is
         * still used when it is genuinely ahead (a walk mid-frontier knows something about what is
         * left); otherwise the count is the honest report and no track is drawn.
         */
        const denominator =
            progress.total !== undefined && progress.total >= progress.containers
                ? progress.total
                : progress.discovered > progress.containers
                  ? progress.discovered
                  : undefined;
        bars.push({
            kind: "containers",
            label: "Containers",
            count:
                denominator === undefined
                    ? `${progress.containers} copied so far`
                    : `${progress.containers} of ${denominator}`,
            ...(denominator !== undefined &&
                denominator > 0 && {
                    percent: Math.min(100, Math.round((progress.containers / denominator) * 100))
                }),
            moving: true
        });
    }
    /*
     * **`waiting` is a queue depth, not a remaining count**, so it is legitimately zero in the middle
     * of the copy — every time the queue drains before the next listings arrive. Hanging the row on
     * it made the files bar blink out and then vanish, which is exactly what it looked like.
     *
     * The ratio is over what this connection *knows about*: everything it has been told to fetch,
     * fetched. So a drained queue is genuinely 100% of the question this bar answers, and **it is
     * drawn that way** rather than left as an empty space: the rule is that a bar goes when the sync
     * is finished and at no other time, and a track that vanishes for the ten seconds between two
     * batches of listings reads as the file copy having stopped. It said `105 copied so far` with
     * nothing beside it while the containers were at 3,600 of 10,111, which is the report this is
     * written from.
     *
     * The count is what stops a full bar meaning "done": while the rows are still arriving, so are
     * the files they reference, and the line says so.
     */
    if (files && (files.waiting > 0 || files.copied > 0)) {
        const known = files.copied + files.waiting;
        bars.push({
            kind: "files",
            label: "Files",
            count:
                files.waiting > 0
                    ? `${files.copied} of ${known}`
                    : rowsMoving
                      ? `${files.copied} here — more come with the containers`
                      : `${files.copied} copied`,
            percent: Math.min(100, Math.round((files.copied / Math.max(1, known)) * 100)),
            moving: files.waiting > 0
        });
    }
    return bars;
}

/**
 * The panel's whole account of the copy (ADR 0041, 0103), in words rather than in a bar.
 *
 * Here rather than in the component because these are the sentences, and the sentences are the
 * feature: "a full progress bar" was the entire report a finished copy gave, which says *nearly done*
 * to anybody who has not been told to read it as *done*. A function can be tested against a state; a
 * template cannot.
 *
 * **It takes both queues**, because the claim it exists to make is about both. The rows arrive over
 * the container push and the bytes over the file push, and the rows finish first — so a version of
 * this that saw only the rows announced that everything readable was on the machine while the files
 * were still coming down, which is the state somebody then opens a PDF in. `files` is optional and
 * absent means *this app cannot say*, which the finished sentence now admits rather than papering
 * over.
 *
 * `now` is passed in so the countdown a waiting pass shows is a subtraction rather than a clock read
 * — the same reason `desktop/survival` takes one.
 */
export function describeCopy(
    progress: BackfillProgress | undefined,
    options: { files?: FileCopyProgress; now?: number } = {}
): CopyStatus | undefined {
    const { files, now = Date.now() } = options;
    if (!progress) {
        return describeFilesOnly(files);
    }
    const rows = stageOf(progress);
    /*
     * **The files can hold the whole copy open.** A pass whose rows are done is not a copy that is
     * done while bytes are still queued, and every other stage is the rows' own — a walk that is
     * still running or has failed is the thing to report, whatever the file queue is doing.
     */
    const filesLeft = files ? files.waiting : 0;
    const stage: CopyStage = rows === "done" && filesLeft > 0 ? "copying" : rows;
    const copied = `${progress.containers} ${progress.containers === 1 ? "container" : "containers"}`;
    const size = progress.bytes > 0 ? `, ${formatBytes(progress.bytes)}` : "";
    const bars = barsFor(progress, files, rows);

    switch (stage) {
        case "never":
            return {
                stage,
                bars,
                moving: false,
                label: "not started",
                headline: "Nothing has been copied yet.",
                detail: "A pass starts when the app has a signed-in window, and then every few hours."
            };
        case "starting":
            return {
                stage,
                bars,
                moving: true,
                label: "starting…",
                // Said out loud, because the first thing a pass does is ask a question and wait for
                // the answer, and a panel that says nothing during it reads as a panel that is broken.
                headline: "Starting — asking the server what this account can read.",
                ...(progress.phase && { detail: phaseWords[progress.phase] })
            };
        case "copying":
            return describeCopying(progress, bars, rows, filesLeft);
        case "waiting":
            return describeWaiting(progress, bars, now);
        case "done":
            return describeDone(progress, files, `${copied}${size}`);
        case "stopped":
            return describeStopped(progress, bars, `${copied}${size}`);
        case "failed":
            return describeFailed(progress, bars);
    }
}

/** {@link describeCopy} for a pass held by the rate limit: its words and, when known, the seconds left after `now`. */
function describeWaiting(progress: BackfillProgress, bars: CopyBar[], now: number): CopyStatus {
    const seconds = progress.resumesAt
        ? Math.max(0, Math.round((Date.parse(progress.resumesAt) - now) / 1000))
        : undefined;
    return {
        stage: "waiting",
        bars,
        moving: true,
        label: "waiting",
        headline: progress.message ?? "Waiting for the server's rate limit.",
        ...(seconds !== undefined && { detail: `Resuming in ${seconds}s.` })
    };
}

/** {@link describeCopy} for a pass stopped part way; `arrived` is what it had copied, said when it is anything. */
function describeStopped(progress: BackfillProgress, bars: CopyBar[], arrived: string): CopyStatus {
    return {
        stage: "stopped",
        bars,
        moving: false,
        label: "stopped",
        headline: progress.message ?? "Stopped part way. It carries on from here next time.",
        ...(progress.containers > 0 && { detail: `${arrived} arrived before it stopped.` })
    };
}

/** {@link describeCopy} for a pass that could not finish: its message, and when it is tried again. */
function describeFailed(progress: BackfillProgress, bars: CopyBar[]): CopyStatus {
    return {
        stage: "failed",
        bars,
        moving: false,
        label: "failed",
        headline: progress.message ?? "The last pass could not finish.",
        detail: "It is tried again when the app starts, and every few hours."
    };
}

/** {@link describeCopy} with no walk to report on: the file queue alone, or nothing. */
function describeFilesOnly(files: FileCopyProgress | undefined): CopyStatus | undefined {
    /*
     * **No walk to report on, which is not the same as nothing happening.**
     *
     * The rows arrive over the container push (ADR 0103) on a machine that has never run a walk,
     * so `backfill` is null there while files are streaming in over the same socket. Returning
     * `undefined` for that hid the file queue behind the absence of the *other* queue — the panel
     * drew nothing at all, which is what a copy that is doing nothing also looks like.
     */
    if (!files || (files.waiting === 0 && files.copied === 0)) {
        return undefined;
    }
    const idle: BackfillProgress = {
        state: "idle",
        containers: 0,
        discovered: 0,
        requests: 0,
        skipped: 0,
        bytes: 0
    };
    const size = files.bytes > 0 ? `, ${formatBytes(files.bytes)}` : "";
    return files.waiting > 0
        ? {
              stage: "copying",
              // `never` for the rows: there is no walk here, so there is no containers row to
              // draw. Passing a moving stage put an empty "0 copied so far" bar beside the files.
              bars: barsFor(idle, files, "never"),
              moving: true,
              label: "copying files",
              headline: `Copying files — ${files.waiting} still to come.`,
              detail: `${files.copied} on this machine${size}.`
          }
        : {
              stage: "done",
              bars: [],
              moving: false,
              label: "up to date",
              headline: "Finished — the files this connection asked for are all on this machine.",
              detail: `${files.copied} ${files.copied === 1 ? "file" : "files"}${size}.`
          };
}

/** The `copying` stage: either the rows still arriving, or the rows done and the files not. */
function describeCopying(progress: BackfillProgress, bars: CopyBar[], rows: CopyStage, filesLeft: number): CopyStatus {
    /*
     * **The rows are done and the files are not.** Its own sentence, because the generic one
     * ("Copying from the server") under a full containers bar and a half-empty files bar is
     * the panel inviting somebody to read the first bar and stop. What is true here is worth
     * a whole line: the tree is here, the bytes in it are not, and opening a file now is the
     * one thing that will not work.
     */
    if (rows === "done") {
        return {
            stage: "copying",
            bars,
            moving: true,
            label: "copying files",
            headline: `Containers are all here. ${filesLeft} ${filesLeft === 1 ? "file is" : "files are"} still on the way.`,
            detail: "A file that has not arrived cannot be opened offline yet; the rest can."
        };
    }
    /*
     * **A batch, not a container — and now several batches at once.**
     *
     * The pass reports `chunk[0]` of a chunk of up to `CONTENTS_LIMIT`, and then spends that
     * chunk's whole cost — children, text projections, blob bytes and documents for all
     * hundred — before the name changes. Said as "Now at X" it reads as one container taking
     * twenty seconds, and the honest version of that sentence is the one that mentions the
     * other ninety-nine. Since the first copy fetches several chunks at a time, the one named
     * here is the most recently started of them rather than the only one in flight, and the
     * sentence says that too: a name that jumps about is otherwise a copy that looks lost.
     */
    const at = progress.current?.title
        ? ` A few batches of up to ${CONTENTS_LIMIT} at once; the latest starts at “${progress.current.title}”.`
        : "";
    /*
     * The phase **is** the headline. It used to be "Copying from the server." with the phase
     * underneath, directly below a section already titled "Copying from the server" — the
     * same sentence twice, and the one line that said what was actually happening demoted to
     * a footnote.
     */
    return {
        stage: "copying",
        bars,
        moving: true,
        label: "copying",
        headline: progress.phase ? phaseWords[progress.phase] : "Copying from the server.",
        ...(at && { detail: at.trim() })
    };
}

/** The `done` stage. `arrived` is the pass's own count and size, already worded. */
function describeDone(progress: BackfillProgress, files: FileCopyProgress | undefined, arrived: string): CopyStatus {
    // What the pass did, not what the machine holds — the usage line above already says that,
    // and after an incremental pass the two are wildly different numbers.
    const did = progress.containers === 0 ? "Nothing had changed." : `${arrived} arrived.`;
    const at = progress.finishedAt ? ` at ${new Date(progress.finishedAt).toLocaleTimeString()}` : "";
    const checks = `Last checked${at}; it checks again when the app starts, and every few hours.`;
    /*
     * **The claim is about both halves, so the sentence names both.**
     *
     * "Everything this account can read is on this machine" was said on the rows alone, and
     * the files it did not mention are the half that decides whether a container can actually
     * be *opened*. Where the app is too old to report them the sentence says that outright:
     * an admission is the one honest answer, and a silence here reads as a yes.
     */
    if (!files) {
        return {
            stage: "done",
            // A finished copy is a sentence. See `barsFor`.
            bars: [],
            moving: false,
            label: "up to date",
            headline: "Finished — everything this account can read is on this machine, as far as its containers go.",
            detail: `${did} This app is too old to say whether their files came too. ${checks}`
        };
    }
    const withFiles =
        files.copied > 0 ? ` ${files.copied} ${files.copied === 1 ? "file" : "files"} came with them.` : "";
    return {
        stage: "done",
        bars: [],
        moving: false,
        label: "up to date",
        headline: "Finished — everything this account can read is on this machine, files and all.",
        detail: `${did}${withFiles} ${checks}`
    };
}

/**
 * What to put in front of somebody when a request failed because there is no server.
 *
 * ### Why this exists
 *
 * The app has always known which of three things went wrong — the copy is meant to hold this and
 * does not yet; this needs the server and always will; the app could not answer it itself — and
 * `store/offline.ts` is a whole table dedicated to keeping them apart. None of it arrived: the local
 * origin wrote its sentence one level up from where `lib/api.ts` reads, so every one of them reached
 * a person as `Request failed with 503`, which says nothing about what happened, nothing about what
 * to do, and looks like a crash. The envelope is fixed; this is the other half — the words, in one
 * place, so a surface does not have to invent them.
 *
 * ### What it adds that the message cannot
 *
 * Whether **waiting** is a reasonable thing to do, which is a question about this machine rather than
 * about the request: the same "not copied yet" means "it is on its way" during a copy and "it is not
 * coming without the server" after one has finished. The copy's own state is right here, so the
 * answer costs a lookup.
 *
 * `undefined` for anything that is not an offline failure — an ordinary 404 or 403 has its own
 * message and this must not paper over it.
 */
export interface FailureWords {
    /** The sentence to lead with. */
    headline: string;
    /** What to add underneath, when there is something true to add. */
    detail?: string;
    /** Whether waiting could change this answer — for a caller deciding whether to offer a retry. */
    waiting: boolean;
}

/** The words for an offline failure, or `undefined` for any other error. See {@link FailureWords}. */
export function describeFailure(error: unknown): FailureWords | undefined {
    // Duck-typed rather than an `instanceof ApiRequestError`: the same shape crosses into plugin
    // code, which has no access to the shell's classes, and nothing here needs the class anyway.
    const failure = error as { code?: unknown; message?: unknown; copyable?: unknown } | null | undefined;
    if (!failure || failure.code !== "offline") {
        return undefined;
    }
    const headline =
        typeof failure.message === "string" && failure.message.length > 0
            ? failure.message
            : "There is no server, and this could not be answered from this machine.";
    if (failure.copyable !== true) {
        // Needs the server, on purpose. Nothing about this machine will change that, so there is
        // nothing to add and nothing to wait for.
        return { headline, waiting: false };
    }

    const state = offlineState.value;
    const files = state?.files;
    const stage = describeCopy(state?.backfill ?? undefined, { files })?.stage;
    if (stage === "copying" || stage === "starting" || stage === "waiting") {
        const left = files && files.waiting > 0 ? ` ${files.waiting} still to come.` : "";
        return { headline, detail: `The copy is still running, so this may yet arrive.${left}`, waiting: true };
    }
    if (stage === "done") {
        /*
         * The uncomfortable one, and the reason it is worth saying: the copy has finished and this is
         * still not here. Waiting will not fix it, and a panel that keeps saying "not copied yet"
         * indefinitely is the thing that made this failure unreadable in the first place.
         */
        return {
            headline,
            detail: "The last copy finished without it, so it needs the server rather than more time.",
            waiting: false
        };
    }
    return { headline, detail: "It arrives when the copy next runs, or when the server is back.", waiting: true };
}
