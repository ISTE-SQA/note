import { logger } from "@/lib/logger";
import { ref, type Ref } from "vue";

/**
 * The updater's state, mirrored from the main process (ADR 0101).
 *
 * Desktop-only, like the offline setting and the VPN, and for the same reason: it is about this
 * machine's copy of the application, which a browser does not have. A reactive mirror of what the
 * main process reports rather than a second copy of anything — every call answers with the whole
 * state, so a panel that was closed for the middle of a download draws the end of it correctly.
 */

export type UpdateState =
    | { state: "idle" }
    | { state: "unsupported"; reason: string }
    | { state: "checking" }
    | { state: "current" }
    | { state: "available"; version: string }
    | { state: "downloading"; version: string; percent: number }
    | { state: "ready"; version: string }
    | { state: "failed"; message: string };

/** What `note:info` answers with. Everything but `contract` is optional to the shell's eyes. */
export interface DesktopInfo {
    contract: number;
    version?: string;
    electron?: string;
    chrome?: string;
    server?: string | null;
}

interface Bridge {
    desktop?: boolean;
    info?: () => Promise<DesktopInfo>;
    update?: (command?: { action: "check" | "download" | "install" }) => Promise<UpdateState>;
    onUpdateChanged?: (listener: (state: UpdateState) => void) => () => void;
}

export const desktopBridge = (): Bridge | undefined => (globalThis as { note?: Bridge }).note;

export const desktopUpdate: Ref<UpdateState | undefined> = ref(undefined);

/** Follows the updater while a view is showing it; returns the unsubscribe. */
export function refreshDesktopUpdate(): () => void {
    const bridge = desktopBridge();
    if (bridge?.desktop !== true || typeof bridge.update !== "function") {
        return () => {};
    }
    void bridge
        .update()
        .then((state) => (desktopUpdate.value = state))
        .catch((error: unknown) => logger.warn("could not read the update state", error));
    return bridge.onUpdateChanged?.((state) => (desktopUpdate.value = state)) ?? (() => {});
}

/**
 * Which version this copy is, for a panel that otherwise cannot say.
 *
 * `info` has been on the bridge since `nativeContract` 2, so this reaches every app that can run this
 * shell — but it is read defensively all the same. An app is always allowed to be older than the
 * shell it is serving (the shell comes from the server, this process does not), and a panel that
 * renders `undefined` because a field was absent is the failure that shape of coupling produces.
 */
export async function desktopVersion(): Promise<string | undefined> {
    const bridge = desktopBridge();
    if (bridge?.desktop !== true || typeof bridge.info !== "function") {
        return undefined;
    }
    try {
        return (await bridge.info()).version;
    } catch (error) {
        logger.warn("could not read the desktop version", error);
        return undefined;
    }
}
