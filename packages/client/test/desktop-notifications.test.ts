// @vitest-environment jsdom
import { announceNotification, watchNativeNotifications } from "@/lib/desktop-notifications";
import type { Notification as Row } from "@note/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A notification said out loud by the operating system (ADR 0053).
 *
 * Three decisions live here and nothing else does: **whether** this is a place where anything should
 * be said — the desktop app, and not while somebody is watching the list the row is landing in — and
 * **which of the two paths** to say it through, because the shell is always the newer half of the
 * desktop app (ADR 0002) and an installed app older than native contract 4 has no `notify` to call.
 *
 * The toast itself is the platform's, and the main process's test owns everything about drawing one.
 */

const containerId = "01912f00-0000-7000-8000-000000000001";

function row(overrides: Partial<Row> = {}): Row {
    return {
        id: "01912f00-0000-7000-8000-0000000000a1",
        source: "shell",
        kind: "workflow.notify",
        containerId,
        title: "Invoice is late",
        body: "Three days, and nobody has replied",
        icon: null,
        color: null,
        actions: [],
        count: 1,
        readAt: null,
        createdAt: "2026-09-12T10:00:00.000Z",
        updatedAt: "2026-09-12T10:00:00.000Z",
        ...overrides
    };
}

interface Asked {
    id: string;
    title: string;
    body?: string;
}

let asked: Asked[];
let activated: string[];
/** What the page's own `Notification` was built with, for the older-app path. */
let fallbacks: { title: string; body?: string; tag?: string; click?: () => void }[];
/** jsdom does not implement it, and the fallback's click asks for it. */
let raised: number;

/** The bridge, as `contextBridge` leaves it: a plain object on the global. */
function bridge(options: { notify?: boolean; desktop?: boolean } = {}): () => void {
    let listener: ((id: string) => void) | undefined;
    const note: Record<string, unknown> = { desktop: options.desktop ?? true, contract: 4 };
    if (options.notify !== false) {
        note.notify = (notification: Asked) => {
            asked.push(notification);
            return Promise.resolve({ shown: true });
        };
        note.onNotificationActivated = (fn: (id: string) => void) => {
            listener = fn;
            return () => {
                listener = undefined;
            };
        };
    }
    (globalThis as { note?: unknown }).note = note;
    return () => listener?.("01912f00-0000-7000-8000-0000000000a1");
}

beforeEach(() => {
    asked = [];
    activated = [];
    fallbacks = [];
    delete (globalThis as { note?: unknown }).note;
    // jsdom has no `Notification`; this is Electron's implementation of it as far as the shell can
    // tell — a constructor that draws something and reports a click.
    class Stub {
        static permission = "granted";
        onclick: (() => void) | undefined;
        constructor(title: string, options?: { body?: string; tag?: string }) {
            const record = { title, body: options?.body, tag: options?.tag, click: () => this.onclick?.() };
            fallbacks.push(record);
        }
    }
    (globalThis as { Notification?: unknown }).Notification = Stub;
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    raised = 0;
    vi.spyOn(globalThis, "focus").mockImplementation(() => {
        raised += 1;
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as { note?: unknown }).note;
});

describe("where it says nothing at all", () => {
    /**
     * A browser has `Notification` too, and reaching for it would mean a permission prompt — which is
     * precisely the interruption ADR 0053 refused to make on somebody's behalf. The desktop app was
     * installed on purpose and its notifications are the operating system's own switch to turn off.
     */
    it("is silent in a browser", () => {
        announceNotification(row(), { centreOpen: false });

        expect(fallbacks).toHaveLength(0);
        expect(asked).toHaveLength(0);
    });

    it("is silent while somebody is watching the centre", () => {
        bridge();
        vi.spyOn(document, "hasFocus").mockReturnValue(true);

        announceNotification(row(), { centreOpen: true });

        expect(asked).toHaveLength(0);
    });

    /** The centre open in a window that is behind something else is the case this feature is for. */
    it("speaks when the centre is open in a window nobody is looking at", () => {
        bridge();

        announceNotification(row(), { centreOpen: true });

        expect(asked).toHaveLength(1);
    });
});

describe("through the app", () => {
    it("hands the row's own text and id to the bridge", () => {
        bridge();

        announceNotification(row(), { centreOpen: false });

        expect(asked).toEqual([
            {
                id: "01912f00-0000-7000-8000-0000000000a1",
                title: "Invoice is late",
                body: "Three days, and nobody has replied",
                // Handed back on a tap, so the shell can open it without looking the row up.
                containerId: "01912f00-0000-7000-8000-000000000001"
            }
        ]);
        // Nothing was drawn by the page: the app is the one holding the toast.
        expect(fallbacks).toHaveLength(0);
    });

    it("sends no body for a notification that has none", () => {
        bridge();

        announceNotification(row({ body: null }), { centreOpen: false });

        expect(asked[0]).toMatchObject({ body: undefined });
    });

    it("takes a click on a toast back to the shell, until it is told to stop", () => {
        const click = bridge();
        const stop = watchNativeNotifications((id) => activated.push(id));

        click();
        expect(activated).toEqual(["01912f00-0000-7000-8000-0000000000a1"]);

        stop();
        click();
        expect(activated).toHaveLength(1);
    });
});

/**
 * The older app.
 *
 * `packages/desktop` only changes when somebody installs an installer, while this shell arrives from
 * the server on the next launch — so on the day this ships, every app in the world has no `notify`.
 * Electron draws the page's own `Notification` with the same platform notification service, which is
 * what makes it a fallback rather than a consolation.
 */
describe("through the page, for an app older than the bridge method", () => {
    it("draws it with the page's own Notification, keyed by the row's id", () => {
        bridge({ notify: false });

        announceNotification(row(), { centreOpen: false });

        expect(fallbacks).toEqual([
            {
                title: "Invoice is late",
                body: "Three days, and nobody has replied",
                tag: "01912f00-0000-7000-8000-0000000000a1",
                click: expect.any(Function)
            }
        ]);
    });

    it("takes a click on that one back to the shell as well", () => {
        bridge({ notify: false });
        watchNativeNotifications((id) => activated.push(id));

        announceNotification(row(), { centreOpen: false });
        fallbacks[0]!.click?.();

        expect(activated).toEqual(["01912f00-0000-7000-8000-0000000000a1"]);
        // All a page can do about being behind another window, and the reason contract 4 exists.
        expect(raised).toBe(1);
    });

    it("says nothing when the page has not been granted permission", () => {
        bridge({ notify: false });
        (globalThis as { Notification?: { permission: string } }).Notification!.permission = "denied";

        announceNotification(row(), { centreOpen: false });

        expect(fallbacks).toHaveLength(0);
    });
});
