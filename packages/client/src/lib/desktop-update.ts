import { logger } from "@/lib/logger";
import { ref, type Ref } from "vue";

/**
 * The updater's state, mirrored from the main process (ADR 0101).
 *
 * Desktop-only, like the offline setting, and for the same reason: it is about this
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
    /** Added after desktop 1.0.12: quits the whole application. Absent on an older app. */
    quit?: () => void;
}

/** The desktop app's bridge as the updater and app info see it, or `undefined` in a browser. */
export const desktopBridge = (): Bridge | undefined => (globalThis as { note?: Bridge }).note;

export const desktopUpdate: Ref<UpdateState | undefined> = ref(undefined);

/**
 * States in which asking again would say nothing new or undo something: a check or a download already
 * under way, or an update already on disk waiting for the next close.
 */
const settled = new Set<UpdateState["state"]>(["checking", "available", "downloading", "ready"]);

/**
 * Follows the updater while a view is showing it; returns the unsubscribe.
 *
 * **With `check`, looking is also asking.** The app checks on its own 45 seconds after launch and then
 * every six hours (`packages/desktop/src/updater.ts`), so a release published in between was listed
 * under Downloads while the panel above it still said "Up to date" — and the only way to reconcile the
 * two was a button. Opening the panel is the moment somebody wants the answer to be current, and a check
 * is one small request for the channel file; so it is made then, unless the state is one a check would
 * only repeat or disturb. Done from the shell rather than the main process because the shell is the
 * half that reaches every installed copy on a reload.
 */
export function refreshDesktopUpdate(options: { check?: boolean } = {}): () => void {
    const bridge = desktopBridge();
    if (bridge?.desktop !== true || typeof bridge.update !== "function") {
        return () => {};
    }
    const update = bridge.update;
    void update()
        .then(async (state) => {
            desktopUpdate.value = state;
            if (options.check && !settled.has(state.state)) {
                desktopUpdate.value = await update({ action: "check" });
            }
        })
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

/**
 * Whether this app can be quit from the shell.
 *
 * `undefined` in a browser, where there is nothing to quit. `false` on a desktop app older than the
 * `quit` bridge method — the shell is always the newer half — which still quits from its tray icon.
 */
export function desktopCanQuit(): boolean | undefined {
    const bridge = desktopBridge();
    if (bridge?.desktop !== true) {
        return undefined;
    }
    return typeof bridge.quit === "function";
}

/** Quits the desktop app. Does nothing where {@link desktopCanQuit} is not `true`. */
export function quitDesktop(): void {
    const bridge = desktopBridge();
    if (bridge?.desktop === true && typeof bridge.quit === "function") {
        bridge.quit();
    }
}
