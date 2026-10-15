import { logger } from "@/lib/logger";
import type { Notification } from "@note/protocol";

/**
 * A notification, said out loud by the operating system (ADR 0053).
 *
 * The centre is a list you go and look at and a badge you can only see while the window is in front
 * of you, so a workflow's Notify step reached nobody who was doing something else — which is the only
 * moment it was ever for. This is the last hop: in the desktop app, the same row also becomes the
 * platform's own notification, and clicking it raises the window and opens what it is about.
 *
 * **The desktop app only.** A browser's notifications need a permission prompt, and asking for one is
 * exactly the interruption ADR 0053 refused to make on somebody's behalf; the app has already been
 * installed on purpose, and its toasts are the operating system's own switch to turn off. So the
 * gate is `note.desktop`, not the presence of `window.Notification` — which a browser has too.
 *
 * Two paths, because the shell is always the newer half of the desktop app (ADR 0002): `note.notify`
 * is native contract 4 and gives a click that raises the window and an answer saying what happened,
 * and an app older than that falls back to the page's own `Notification`, which Electron also draws
 * with the platform's notification service. Neither is reached in a browser.
 */

/** What `note:notify` answers. `unsupported` is a machine with no notification service. */
export interface NativeNotificationResult {
    shown: boolean;
    reason?: "unsupported" | "rate-limited" | "empty";
}

interface Bridge {
    desktop?: boolean;
    notify?: (notification: {
        id: string;
        title: string;
        body?: string;
        silent?: boolean;
        /** What it is about, handed back on a tap. The Android app only; Electron ignores it. */
        containerId?: string;
    }) => Promise<NativeNotificationResult | undefined>;
    /** `containerId` is given back by apps that carry it (Android, 2026-10-15); older ones give only the id. */
    onNotificationActivated?: (listener: (id: string, containerId?: string) => void) => () => void;
    /** Takes toasts away by id, or every one for `null`. Newer apps only; feature-detected. */
    closeNotifications?: (ids: string[] | null) => Promise<void>;
}

const bridge = (): Bridge | undefined => (globalThis as { note?: Bridge }).note;

/** Whether this is the desktop app at all. Everything below is a no-op when it is not. */
function inDesktopApp(): boolean {
    return bridge()?.desktop === true;
}

/**
 * Who to tell when somebody clicks one.
 *
 * Module scope rather than a parameter of {@link announceNotification} because both paths need it and
 * one of them — the fallback's `onclick` — fires long after the call that created the toast.
 */
let activated: ((id: string, containerId?: string) => void) | undefined;

/**
 * Says a notification out loud, if there is anywhere to say it and anything to gain by saying it.
 *
 * Fire and forget: a toast that could not be drawn is not something to report to the person it was
 * about, and the row is in the centre either way.
 */
export function announceNotification(notification: Notification, context: { centreOpen: boolean }): void {
    if (!inDesktopApp() || !worthSaying(context)) {
        return;
    }
    const said = {
        id: notification.id,
        title: notification.title,
        body: notification.body ?? undefined,
        containerId: notification.containerId ?? undefined
    };
    const note = bridge();
    if (typeof note?.notify === "function") {
        void note
            .notify(said)
            .then((result) => {
                if (result && result.shown === false) {
                    // Not a failure to report anywhere a person would see it: the centre holds the
                    // row. Logged because "the app said nothing" is otherwise unanswerable.
                    logger.debug(`the app did not show a notification: ${result.reason ?? "unknown"}`);
                }
            })
            .catch((error: unknown) => logger.warn("could not hand a notification to the app", error));
        return;
    }
    fallback(said);
}

/**
 * Takes the operating system's notifications for these rows away: they were read or dismissed, here
 * or on another device, and a toast still sitting in Windows' Action Center or a phone's shade is
 * news that is no longer true. Feature-detected; an app without it keeps its toasts, as it did.
 */
export function retractNotifications(ids: readonly string[] | "all"): void {
    const note = bridge();
    if (!inDesktopApp() || typeof note?.closeNotifications !== "function") {
        return;
    }
    if (ids !== "all" && ids.length === 0) {
        return;
    }
    void note
        .closeNotifications(ids === "all" ? null : [...ids])
        .catch((error: unknown) => logger.debug("could not take a notification back", error));
}

/**
 * Whether the operating system should say it, given what the person is already looking at.
 *
 * One case is excluded and only one: the window has focus **and** the centre is open, which is
 * somebody watching the list the row is landing in. Everything else — the window behind a browser,
 * minimised, on another desktop, or in front of somebody reading a document — is the case this
 * feature exists for, and second-guessing it further would reinvent the mute settings that already
 * decide whether a notification happens at all (§9).
 */
function worthSaying(context: { centreOpen: boolean }): boolean {
    return !(context.centreOpen && document.hasFocus());
}

/**
 * The page's own `Notification`, for an app older than native contract 4.
 *
 * Electron implements this with the same platform notification service the bridge uses, so what is
 * lost is the window being raised on click (the page can only ask, and a page cannot raise a window
 * behind another application) and the answer saying whether anything was drawn. `tag` is the id, so a
 * re-raised row replaces its own toast rather than adding a second one — the same property the
 * bridge's map gives the newer path.
 */
function fallback(said: { id: string; title: string; body?: string; containerId?: string }): void {
    const Constructor = (globalThis as { Notification?: typeof Notification }).Notification;
    if (!Constructor || Constructor.permission !== "granted") {
        return;
    }
    try {
        const toast = new Constructor(said.title, { body: said.body, tag: said.id });
        toast.onclick = () => {
            // Best effort, and it is the reason contract 4 exists: this raises the window on some
            // platforms and is ignored on others.
            globalThis.focus?.();
            activated?.(said.id, said.containerId);
        };
    } catch (error) {
        logger.warn("could not show a notification", error);
    }
}

/**
 * Starts listening for clicks on the toasts, and returns the unsubscribe.
 *
 * Safe to call in a browser, where it subscribes to nothing. The handler is given the id the shell
 * sent; the empty string is the app's collapsed "several arrived at once" toast, which is a request
 * to open the centre and nothing more. `containerId` comes back from an app that carried it.
 */
export function watchNativeNotifications(activate: (id: string, containerId?: string) => void): () => void {
    if (!inDesktopApp()) {
        return () => {};
    }
    activated = activate;
    const stop = bridge()?.onNotificationActivated?.(activate);
    return () => {
        activated = undefined;
        stop?.();
    };
}
