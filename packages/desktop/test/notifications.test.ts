import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
// Type-only, so it is erased rather than importing the module before `vi.mock` is in place.
import type { NativeToast } from "../src/notifications.js";

vi.mock("electron", () => ({
    // Never constructed here: every test hands `make` its own toast. It exists so importing the
    // module under test does not need Electron's native binding.
    Notification: class {
        static isSupported(): boolean {
            return true;
        }
    }
}));

const { activationId, appUserModelId, NativeNotifications, toastXml } = await import("../src/notifications.js");

/**
 * The operating system's notifications (ADR 0053).
 *
 * What is worth testing is not that Electron can draw a toast — it can, and nothing in this process
 * could prove it on a machine with no notification service — but the four decisions this module makes
 * about *whether and how* to ask it to: a machine that cannot, a burst that would bury a desktop, a
 * row the server re-raised onto a toast already on screen, and a click, which is the only reason any
 * of it exists.
 */

/** A toast the module built, with the two things the platform would otherwise do to it. */
interface Shown {
    title: string;
    body: string;
    silent: boolean;
    shows: number;
    closes: number;
    show(): void;
    close(): void;
    on(event: "click" | "close", listener: () => void): NativeToast;
    /** What the person does: clicks it, or lets it go away. */
    click(): void;
    dismiss(): void;
}

let drawn: Shown[];
let activated: string[];
let reveals: number;
let supported: boolean;
let now: number;
let notifications: InstanceType<typeof NativeNotifications>;

function toast(created: { title: string; body: string; silent: boolean }): Shown {
    const listeners = new Map<string, () => void>();
    const record: Shown = {
        ...created,
        shows: 0,
        closes: 0,
        show: () => {
            record.shows += 1;
        },
        close: () => {
            record.closes += 1;
        },
        on: (event, listener) => {
            listeners.set(event, listener);
            return record;
        },
        click: () => listeners.get("click")?.(),
        dismiss: () => listeners.get("close")?.()
    };
    drawn.push(record);
    return record;
}

beforeEach(() => {
    drawn = [];
    activated = [];
    reveals = 0;
    supported = true;
    now = 1_000_000;
    notifications = new NativeNotifications({
        log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        onActivate: (id) => activated.push(id),
        reveal: () => (reveals += 1),
        make: toast,
        supported: () => supported,
        now: () => now
    });
});

describe("saying something through the operating system", () => {
    it("shows what the shell asked for, once", () => {
        expect(notifications.show({ id: "a", title: "Invoice is late", body: "Three days" })).toEqual({ shown: true });

        expect(drawn).toHaveLength(1);
        expect(drawn[0]).toMatchObject({ title: "Invoice is late", body: "Three days", silent: false, shows: 1 });
    });

    /**
     * A machine with no notification service is a fact about the machine, not a failure. The shell is
     * told which of the two it was, because a caller that cannot tell them apart has no way to say
     * anything useful in diagnostics — and the centre in the window is correct either way.
     */
    it("says a machine cannot rather than trying", () => {
        supported = false;

        expect(notifications.show({ id: "a", title: "Invoice is late" })).toEqual({
            shown: false,
            reason: "unsupported"
        });
        expect(drawn).toHaveLength(0);
    });

    it("refuses a notification with nothing to say", () => {
        expect(notifications.show({ id: "a", title: "   " })).toEqual({ shown: false, reason: "empty" });
        expect(drawn).toHaveLength(0);
    });

    /**
     * A notification's dedup key, at the other end. The server coalesces a second emission onto the same
     * row — same id, bumped count, unread again — and the shell forwards it. Two toasts for one row
     * would be the platform disagreeing with the list behind it.
     */
    it("replaces the toast of a row the server re-raised", () => {
        notifications.show({ id: "a", title: "1 new mail" });
        notifications.show({ id: "a", title: "2 new mails" });

        expect(drawn.map((one) => one.title)).toEqual(["1 new mail", "2 new mails"]);
        // The first was taken off the screen rather than left under the second.
        expect(drawn[0]!.closes).toBe(1);
        expect(drawn[1]!.closes).toBe(0);
    });

    it("keeps a second row beside the first", () => {
        notifications.show({ id: "a", title: "Invoice is late" });
        notifications.show({ id: "b", title: "Nobody replied" });

        expect(drawn).toHaveLength(2);
        expect(drawn[0]!.closes).toBe(0);
    });

    it("clamps what a toast may say", () => {
        notifications.show({ id: "a", title: "t".repeat(400), body: "b".repeat(4000) });

        expect(drawn[0]!.title).toHaveLength(200);
        expect(drawn[0]!.body).toHaveLength(500);
    });
});

/**
 * The ceiling.
 *
 * A `notify` node inside a loop is one line of a graph, and this product has already produced a
 * mirror that re-triggered itself 2,292 times a minute. The same shape reaching the operating system
 * is a screen nobody can use, so the eleventh toast in a minute becomes one that says several
 * arrived — and the rows themselves are untouched, in the centre, where they were never rate-limited.
 */
describe("a burst", () => {
    it("collapses into one toast past the ceiling, and only one", () => {
        for (let index = 0; index < 10; index += 1) {
            expect(notifications.show({ id: `n${index}`, title: `Row ${index}` }).shown).toBe(true);
        }

        expect(notifications.show({ id: "n10", title: "Row 10" })).toEqual({ shown: false, reason: "rate-limited" });
        expect(notifications.show({ id: "n11", title: "Row 11" })).toEqual({ shown: false, reason: "rate-limited" });

        // Eleven toasts for twelve notifications: ten rows and one "several arrived at once".
        expect(drawn).toHaveLength(11);
        expect(drawn[10]).toMatchObject({ title: "More notifications", silent: true });
    });

    /** And the collapsed one is a door: clicking it opens the centre, which is the empty id. */
    it("opens the centre from the collapsed toast", () => {
        for (let index = 0; index < 11; index += 1) {
            notifications.show({ id: `n${index}`, title: `Row ${index}` });
        }
        drawn[10]!.click();

        expect(activated).toEqual([""]);
        expect(reveals).toBe(1);
    });

    it("serves again once the minute has rolled, and may collapse afresh", () => {
        for (let index = 0; index < 11; index += 1) {
            notifications.show({ id: `n${index}`, title: `Row ${index}` });
        }
        now += 60_001;

        expect(notifications.show({ id: "later", title: "Later" })).toEqual({ shown: true });
        for (let index = 0; index < 10; index += 1) {
            notifications.show({ id: `m${index}`, title: `More ${index}` });
        }

        // A second collapsed toast, because this is a second burst and not the same one continuing.
        expect(drawn.filter((one) => one.title === "More notifications")).toHaveLength(2);
    });
});

/**
 * Every window asks.
 *
 * Each window is its own renderer with its own socket, so one notification from the server reaches
 * this process once per open window — the hidden one that keeps the app alive in the background
 * among them. It is one toast, one sound and one place under the ceiling.
 */
describe("the same notification from several windows", () => {
    it("is shown once, and each window is told it was shown", () => {
        for (let window = 0; window < 3; window += 1) {
            expect(notifications.show({ id: "a", title: "Invoice is late", body: "Three days" })).toEqual({
                shown: true
            });
        }

        expect(drawn).toHaveLength(1);
        expect(drawn[0]!.closes).toBe(0);
    });

    it("does not spend the ceiling once per window", () => {
        for (let index = 0; index < 10; index += 1) {
            for (let window = 0; window < 3; window += 1) {
                notifications.show({ id: `n${index}`, title: `Row ${index}` });
            }
        }

        expect(drawn.map((one) => one.title)).not.toContain("More notifications");
        expect(drawn).toHaveLength(10);
    });

    it("is a new toast again once the moment has passed", () => {
        notifications.show({ id: "a", title: "Invoice is late" });
        now += 15_000;
        notifications.show({ id: "a", title: "Invoice is late" });

        expect(drawn).toHaveLength(2);
        expect(drawn[0]!.closes).toBe(1);
    });

    /** A refusal put nothing on screen, so the next window's copy is not a repeat of anything. */
    it("does not remember a notification that was refused", () => {
        supported = false;
        notifications.show({ id: "a", title: "Invoice is late" });
        supported = true;

        expect(notifications.show({ id: "a", title: "Invoice is late" })).toEqual({ shown: true });
        expect(drawn).toHaveLength(1);
    });
});

describe("a click", () => {
    /**
     * The whole point, and the half a page cannot do: the window may be minimised or behind another
     * application, and only this process can raise it. The *navigation* stays in the window — it is
     * where every rule about whether a container can be opened already lives.
     */
    it("raises the window and hands the id back to the shell", () => {
        notifications.show({ id: "a", title: "Invoice is late" });
        drawn[0]!.click();

        expect(reveals).toBe(1);
        expect(activated).toEqual(["a"]);
    });

    it("forgets a toast that has been clicked, so the next one with that id is a new toast", () => {
        notifications.show({ id: "a", title: "First" });
        drawn[0]!.click();
        notifications.show({ id: "a", title: "Second" });

        // Nothing was closed: the first toast was already gone when the second was raised.
        expect(drawn[0]!.closes).toBe(0);
        expect(drawn[1]!.shows).toBe(1);
    });

    it("forgets one the person dismissed", () => {
        notifications.show({ id: "a", title: "First" });
        drawn[0]!.dismiss();
        notifications.show({ id: "a", title: "Second" });

        expect(drawn[0]!.closes).toBe(0);
    });
});

/** ADR 0210: a click on Windows is reported twice, and one read elsewhere takes the toast back. */
describe("a click reported twice", () => {
    it("is one click", () => {
        notifications.show({ id: "a", title: "Invoice is late" });
        drawn[0]!.click();
        notifications.activated("a");

        expect(activated).toEqual(["a"]);
        expect(reveals).toBe(1);
    });

    it("is two when they are a moment apart", () => {
        notifications.activated("a");
        now += 5_000;
        notifications.activated("a");

        expect(activated).toEqual(["a", "a"]);
    });

    it("of a toast this process never held still opens it", () => {
        notifications.activated("gone");

        expect(activated).toEqual(["gone"]);
        expect(reveals).toBe(1);
    });
});

describe("taking a toast back", () => {
    it("closes the ones named, and only those", () => {
        notifications.show({ id: "a", title: "One" });
        notifications.show({ id: "b", title: "Two" });

        notifications.retract(["a", "unknown"]);

        expect(drawn.map((one) => one.closes)).toEqual([1, 0]);
    });

    it("closes every one for null", () => {
        notifications.show({ id: "a", title: "One" });
        notifications.show({ id: "b", title: "Two" });

        notifications.retract(null);

        expect(drawn.map((one) => one.closes)).toEqual([1, 1]);
    });

    /** Windows calls a toast that timed out into Action Center closed; it is still there to remove. */
    it("still reaches one the platform called closed, where it is asked to hold them", () => {
        notifications = new NativeNotifications({
            log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
            onActivate: (id) => activated.push(id),
            reveal: () => (reveals += 1),
            make: toast,
            supported: () => true,
            now: () => now,
            holdClosed: true
        });
        notifications.show({ id: "a", title: "One" });
        drawn[0]!.dismiss();

        notifications.retract(["a"]);

        expect(drawn[0]!.closes).toBe(1);
    });
});

describe("a Windows toast", () => {
    it("carries its id in launch, which an activation hands back", () => {
        const xml = toastXml({ id: "0192-ab", title: "Tom & Jerry <3", body: "", silent: true });

        expect(xml).toContain('launch="note-notification:0192-ab"');
        expect(xml).toContain("Tom &#38; Jerry &#60;3");
        expect(xml).toContain('<audio silent="true"/>');
        expect(activationId("note-notification:0192-ab")).toBe("0192-ab");
    });

    it("opens the centre for an activation it cannot place", () => {
        expect(activationId("")).toBe("");
        expect(activationId("--something-else")).toBe("");
    });
});

describe("closing up", () => {
    it("takes every toast off the screen with the window", () => {
        notifications.show({ id: "a", title: "One" });
        notifications.show({ id: "b", title: "Two" });

        notifications.dismissAll();

        expect(drawn.map((one) => one.closes)).toEqual([1, 1]);
    });
});

/**
 * The identity a Windows toast is filed under.
 *
 * It has to be the `appId` the installer writes onto the Start Menu shortcut, or the platform shows
 * the notification under Electron's own name — or, on some builds of Windows, not at all. Two files,
 * no mechanism to keep them in step, and a mismatch that nothing on this operating system can
 * observe: exactly the shape a test is for.
 */
describe("the application identity", () => {
    it("is the appId the installer writes onto the shortcut", () => {
        const builder = readFileSync(join(import.meta.dirname, "..", "electron-builder.yml"), "utf8");
        const declared = /^appId:\s*(\S+)\s*$/m.exec(builder)?.[1];

        expect(declared).toBe(appUserModelId);
    });
});
