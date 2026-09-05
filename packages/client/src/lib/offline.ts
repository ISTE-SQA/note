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
}

export interface OfflineState {
    policy: OfflinePolicy;
    /** What the copy costs on this machine right now. */
    usage: { bytes: number; rows: number };
    /** Null where this installation keeps nothing, so there is no walk to report on. */
    backfill?: BackfillProgress | null;
    /**
     * Absent from an app that predates it, which is not the same as an app with no plugins copied —
     * the shell updates itself from the server and the main process does not (ADR 0039), so this is
     * read as "this app cannot say" and nothing is drawn.
     */
    plugins?: PluginCopyProgress | null;
    /**
     * False when the operating system offers no keyring to hold the store's key. There is then no
     * local copy at all, deliberately: an unencrypted one would be a silent downgrade of the thing
     * being asked for.
     */
    available: boolean;
    /**
     * Whose copy this is (ADR 0112). A copy is kept per account and opens only for the account it
     * belongs to; absent from an app that predates the distinction, and null while nobody is
     * signed in.
     */
    account?: { id: string; email: string } | null;
    /** How many other accounts keep a copy on this machine. Those are kept, and closed. */
    others?: number;
    /**
     * A restore in flight, or null when there is none (ADR 0120).
     *
     * The push is one IPC call that may run for an hour, so what it has done so far is read off this
     * answer — the one the panel already polls — rather than pushed over a bridge method nobody's
     * installed app would have.
     */
    restore?: RestoreProgress | null;
}

/** One thing waiting to be sent (ADR 0043). */
export interface OutboxItem {
    id: string;
    pluginId: string;
    containerId: string;
    action: string;
    state: "waiting" | "sending" | "failed";
    attempts: number;
    /** When the person pressed Send. What goes out later carries the time it went, not this one. */
    queuedAt: number;
    failure?: string;
}

interface Bridge {
    desktop?: boolean;
    offline?: (policy?: OfflinePolicy) => Promise<{ ok: boolean; message?: string } & Partial<OfflineState>>;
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
    restore?: RestoreProgress & { documents?: number; damaged: string[] };
}

/**
 * A restore, as it goes (ADR 0120).
 *
 * Every number is optional in practice — an app older than the field sends nothing, and this shell
 * reaches every installed app on its next launch (ADR 0039) — so the panel renders an absent count
 * as "this app cannot say" rather than as a zero.
 */
export interface RestoreProgress {
    created: number;
    skipped: number;
    files?: number;
    inherited?: number;
    failed: { id: string; reason: string }[];
    total?: number;
    /** When the server's write budget refills, while the push is waiting for it. */
    waitingUntil?: string;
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
            policy: answer.policy ?? { mode: "nothing" },
            usage: answer.usage ?? { bytes: 0, rows: 0 },
            available: answer.available ?? false,
            backfill: answer.backfill ?? null,
            plugins: answer.plugins ?? null,
            account: answer.account ?? null,
            others: answer.others ?? 0,
            // Null while nothing is being pushed, and absent from an app older than the field — both
            // of which the panel draws as no bar at all.
            restore: answer.restore ?? null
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
