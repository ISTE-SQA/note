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

interface Bridge {
    desktop?: boolean;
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
