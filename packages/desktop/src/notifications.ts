import { Notification } from "electron";
import type { Logger } from "./logger.js";

/**
 * The operating system's notifications (ADR 0053).
 *
 * The centre in the shell is a list you go and look at, and a badge on a rail you can only see while
 * the window is in front of you — so a workflow's `notify` node reached nobody who was doing
 * something else, which is the only moment it was ever for. What is missing is not a surface in the
 * product; it is the one the operating system already has, and which every other application on the
 * machine uses to say a sentence to somebody who is not looking.
 *
 * **The window decides what is worth saying and this decides how to say it.** The shell holds the
 * row, the mute settings and the knowledge of whether the person is already reading the centre; this
 * process holds the window handle, the application identity the platform's toast is keyed by, and the
 * only thing a page genuinely cannot do — raise a window that is behind another one. The bridge
 * between the two is one call and one event.
 *
 * ADR 0053 is unchanged by this and is the reason it is safe: nothing here decides to notify. A
 * notification exists because somebody drew a graph that says so, and this carries it the last hop.
 */

/** The identity a Windows toast is grouped under. Must be `appId` in `electron-builder.yml`. */
export const appUserModelId = "org.note.desktop";

/**
 * The COM class Windows activates when a toast is clicked (ADR 0210). Fixed, and never to be changed:
 * a toast in Action Center names the one that was current when it was shown.
 */
export const toastActivatorClsid = "{6F0B7C8E-2D4A-4E9B-9C1F-5A3E8D7B2C41}";

/** What the shell asks to have said. Text only: the icon on the toast is the application's own. */
export interface NativeNotificationRequest {
    /**
     * The notification's id, handed back when somebody clicks the toast. A second request with an id
     * that is still on screen **replaces** it rather than adding a second toast — which is exactly
     * what the server's dedup key means when it re-raises a row.
     */
    id: string;
    title: string;
    body?: string;
    /** No sound. The shell asks for this when it is re-raising something already seen. */
    silent?: boolean;
}

/**
 * Whether it was said, and if not, why — for the shell's diagnostics and for a test to assert on.
 *
 * `unsupported` is a platform with no notification service (a Linux session with no daemon, a
 * container), and it is a fact about the machine rather than a failure: the centre in the window is
 * still there and still correct.
 */
export type NativeNotificationResult =
    | { shown: true }
    | { shown: false; reason: "unsupported" | "rate-limited" | "empty" };

/** The part of Electron's `Notification` used here, so a test can hand over something else. */
export interface NativeToast {
    show(): void;
    close(): void;
    on(event: "click" | "close", listener: () => void): this;
}

export interface NativeNotificationOptions {
    log: Logger;
    /** A toast was clicked. The id is the shell's own; `""` is the collapsed one below. */
    onActivate: (id: string) => void;
    /** Brings the window forward, because a click on a toast is a request to look at something. */
    reveal: () => void;
    /** Injected by the test. Defaults to Electron's own; `id` is the toast's tag. */
    make?: (options: { id: string; title: string; body: string; silent: boolean }) => NativeToast;
    /**
     * Whether a toast the platform reported closed is still held, so that it can be taken back when
     * it is read somewhere else. Windows reports a toast that timed out into Action Center as closed,
     * and it is still there to be clicked and still worth removing. Defaults to Windows.
     */
    holdClosed?: boolean;
    /** Injected by the test. Defaults to whether this platform has a notification service. */
    supported?: () => boolean;
    now?: () => number;
}

/**
 * The ceiling, and why there is one.
 *
 * A `notify` node inside a loop is one line of a graph, and the shell forwards every frame the server
 * sends: a mirror that re-triggered itself once produced 2,292 writes a minute here, and the same
 * shape reaching the operating system is a screen nobody can use and, on Windows, a notification
 * centre with a thousand rows in it. Ten a minute is far above anything a person built on purpose and
 * far below anything that makes a desktop unusable.
 *
 * What happens past it is deliberately not "drop silently": one collapsed toast is shown, saying that
 * more are waiting, and it opens the centre — where the whole list is, correct and complete, because
 * the rows themselves were never the thing being rate-limited.
 */
const maxPerWindow = 10;
const windowMs = 60_000;

/** Live toasts are kept so a re-raise can replace one, and this bounds that map for a desktop with no service to close them. */
const maxTracked = 32;

/**
 * How long the same toast asked for again is the same request, rather than a new one.
 *
 * **Every window asks.** Each window is its own renderer with its own socket, so one `notify` frame
 * from the server arrives once per open window — including the hidden one that keeps the app alive in
 * the background — and each of them forwards it. Three windows were three calls here, each counting
 * against the ceiling below and each sounding again as it replaced the toast before it.
 *
 * Keyed by what the toast says as well as its id, so a re-raise that changed the text ("2 new mails")
 * still replaces the toast on screen. An identical one inside the window is dropped, which costs
 * nothing even when the server really did send it twice: that toast is still showing.
 */
const repeatMs = 15_000;

/** What a toast may say. A notification's own limits are 200 and 2000; the second is a paragraph, not a toast. */
const maxTitle = 200;
const maxBody = 500;

/**
 * The operating system's notifications (ADR 0053, 0210): shows a toast the shell asked for, takes
 * it down again, and hands a click back to the shell.
 */
export class NativeNotifications {
    private readonly live = new Map<string, NativeToast>();
    /** When each of the last {@link maxPerWindow} toasts was shown, oldest first. */
    private readonly shown: number[] = [];
    /** Whether the collapsed "more are waiting" toast has already been shown for this burst. */
    private collapsed = false;
    /** When each toast was last shown, by what it said. See {@link repeatMs}. */
    private readonly recent = new Map<string, number>();
    private readonly make: (options: { id: string; title: string; body: string; silent: boolean }) => NativeToast;
    private readonly supported: () => boolean;
    private readonly now: () => number;
    private readonly holdClosed: boolean;
    /** The last activation handed on, so the two reports Windows makes of one click are one click. */
    private lastActivation: { id: string; at: number } | undefined;

    constructor(private readonly options: NativeNotificationOptions) {
        this.make = options.make ?? electronToast;
        this.holdClosed = options.holdClosed ?? process.platform === "win32";
        this.supported = options.supported ?? (() => Notification.isSupported());
        this.now = options.now ?? (() => Date.now());
    }

    show(request: NativeNotificationRequest): NativeNotificationResult {
        const title = request.title.trim();
        if (title === "") {
            // A toast with no title is a blank rectangle on somebody's screen, and there is nothing
            // this process could put there: it does not know what the notification was about.
            return { shown: false, reason: "empty" };
        }
        if (!this.supported()) {
            return { shown: false, reason: "unsupported" };
        }
        // Clamped, because the page is where plugin code runs and the bridge is reachable from
        // it. The protocol already bounds a notification's text; this bounds *a toast*, which is a strip of
        // somebody's screen rather than a row in a list they chose to scroll.
        const created = {
            title: title.slice(0, maxTitle),
            body: (request.body ?? "").trim().slice(0, maxBody),
            silent: request.silent === true
        };
        // Only what was actually shown is remembered: a request that was refused has put nothing on
        // screen for the next window's copy of it to be a repeat of.
        const said = JSON.stringify([request.id, created.title, created.body]);
        if (this.repeated(said)) {
            return { shown: true };
        }
        if (!this.allow()) {
            this.collapse();
            return { shown: false, reason: "rate-limited" };
        }
        this.recent.set(said, this.now());
        this.raise(request.id, created);
        return { shown: true };
    }

    /** Whether this exact toast was shown within {@link repeatMs}, forgetting the ones that were not. */
    private repeated(said: string): boolean {
        const now = this.now();
        for (const [key, at] of this.recent) {
            if (now - at >= repeatMs) {
                this.recent.delete(key);
            }
        }
        return this.recent.has(said);
    }

    /**
     * A toast was clicked: the window comes forward and the shell is told which.
     *
     * Two routes lead here on Windows and both fire for one click while the toast's object is alive —
     * its own `click`, and `Notification.handleActivation` in `main.ts`, which is the one that also
     * hears a click in Action Center after the object is gone, or one that started the app. The
     * second report of the same id inside a second is dropped.
     */
    activated(id: string): void {
        const now = this.now();
        if (this.lastActivation?.id === id && now - this.lastActivation.at < 1_000) {
            return;
        }
        this.lastActivation = { id, at: now };
        this.live.delete(id);
        this.options.reveal();
        this.options.onActivate(id);
    }

    /**
     * Takes toasts back: read or dismissed, here or on another device (`note.closeNotifications`).
     * `null` is every one. Only a toast this process still holds can be taken back.
     */
    retract(ids: readonly string[] | null): void {
        if (ids === null) {
            this.dismissAll();
            return;
        }
        for (const id of ids) {
            const toast = this.live.get(id);
            if (toast) {
                this.live.delete(id);
                close(toast);
            }
        }
    }

    /** Closes everything still on screen. Called when the window goes, and on the way out. */
    dismissAll(): void {
        for (const toast of this.live.values()) {
            close(toast);
        }
        this.live.clear();
    }

    // --- the rate limit ------------------------------------------------------------------------------

    private allow(): boolean {
        const now = this.now();
        while (this.shown.length > 0 && now - this.shown[0]! >= windowMs) {
            this.shown.shift();
        }
        if (this.shown.length >= maxPerWindow) {
            return false;
        }
        // Under the ceiling again, so the burst is over: a later one gets its own collapsed toast
        // rather than being refused in silence because an earlier one had already used it.
        this.collapsed = false;
        this.shown.push(now);
        return true;
    }

    /**
     * One toast for a burst, pointing at the centre.
     *
     * It carries no count. The number that mattered would be the number *since somebody last looked*,
     * which lives in the window as the badge and is right there behind the toast — and a count this
     * process computed would be the number it happened to have refused, which is a different and
     * misleading thing.
     */
    private collapse(): void {
        if (this.collapsed) {
            return;
        }
        this.collapsed = true;
        this.options.log.warn({ maxPerWindow }, "more notifications than the desktop will show at once");
        this.raise("", {
            title: "More notifications",
            body: "Several arrived at once. Open Note to see them.",
            silent: true
        });
    }

    // --- the toast itself ----------------------------------------------------------------------------

    private raise(id: string, created: { title: string; body: string; silent: boolean }): void {
        // A re-raise of a row already on screen: the same notification said again, not a second one.
        const previous = this.live.get(id);
        if (previous) {
            this.live.delete(id);
            close(previous);
        }
        let toast: NativeToast;
        try {
            toast = this.make({ id, ...created });
        } catch (error) {
            // Constructing one can throw on a platform whose notification service went away between
            // `isSupported` and here. It is a sentence nobody reads, not a reason to lose the process.
            this.options.log.warn({ error: String(error) }, "could not build a native notification");
            return;
        }
        toast.on("click", () => this.activated(id));
        toast.on("close", () => {
            if (!this.holdClosed && this.live.get(id) === toast) {
                this.live.delete(id);
            }
        });
        this.live.set(id, toast);
        this.forget();
        try {
            toast.show();
        } catch (error) {
            this.options.log.warn({ error: String(error) }, "could not show a native notification");
        }
    }

    /**
     * Drops the oldest handles once there are more than {@link maxTracked}.
     *
     * `close` is the only thing that empties this map, and it is the platform's event: a Linux session
     * with a notification service that never reports one leaves every handle here for the life of the
     * process. Forgetting the oldest costs the ability to *replace* a toast that old, which no dedup
     * key in practice re-raises, and it is the difference between a bounded map and a leak.
     */
    private forget(): void {
        while (this.live.size > maxTracked) {
            const oldest = this.live.keys().next();
            if (oldest.done === true) {
                return;
            }
            this.live.delete(oldest.value);
        }
    }
}

/**
 * The launch argument a Windows toast carries, which is what `Notification.handleActivation` hands
 * back when it is clicked — including after this process forgot the toast, or was not running.
 */
const launchPrefix = "note-notification:";

/** The shell's id out of an activation's arguments; `""` (open the centre) for anything else. */
export function activationId(argumentsString: string): string {
    if (!argumentsString.startsWith(launchPrefix)) {
        return "";
    }
    try {
        return decodeURIComponent(argumentsString.slice(launchPrefix.length));
    } catch {
        return "";
    }
}

/** A Windows toast's XML, with the id in `launch`: Electron's own carries nothing a click could use. */
export function toastXml(created: { id: string; title: string; body: string; silent: boolean }): string {
    const text = (value: string): string => `<text>${escapeXml(value)}</text>`;
    return (
        `<toast launch="${escapeXml(launchPrefix + encodeURIComponent(created.id))}" activationType="foreground">` +
        `<visual><binding template="ToastGeneric">${text(created.title)}${created.body ? text(created.body) : ""}</binding></visual>` +
        (created.silent ? `<audio silent="true"/>` : "") +
        `</toast>`
    );
}

function escapeXml(value: string): string {
    return value.replace(/[<>&"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function electronToast(created: { id: string; title: string; body: string; silent: boolean }): NativeToast {
    // The tag is the id, so a toast has a name the platform keeps. Windows allows 64 characters; a
    // notification id is a UUID, and the collapsed toast's empty one is given a name of its own.
    const options = {
        title: created.title,
        body: created.body,
        silent: created.silent,
        id: (created.id || "more").slice(0, 64)
    };
    if (process.platform === "win32") {
        return new Notification({ ...options, toastXml: toastXml(created) }) as NativeToast;
    }
    return new Notification(options) as NativeToast;
}

function close(toast: NativeToast): void {
    try {
        toast.close();
    } catch {
        // Closing a toast the platform has already taken away is not an error worth a line.
    }
}
