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

export interface OfflineState {
    policy: OfflinePolicy;
    /** What the copy costs on this machine right now. */
    usage: { bytes: number; rows: number };
    /**
     * False when the operating system offers no keyring to hold the store's key. There is then no
     * local copy at all, deliberately: an unencrypted one would be a silent downgrade of the thing
     * being asked for.
     */
    available: boolean;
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
            available: answer.available ?? false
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

/** Follows the queue while a view is showing it; returns the unsubscribe. */
export function watchOutbox(): () => void {
    void loadOutbox();
    return bridge()?.onOutboxChanged?.(() => void loadOutbox()) ?? (() => {});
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
