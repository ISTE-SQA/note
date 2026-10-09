import { afterEach, describe, expect, it, vi } from "vitest";
import { UNMIRRORED_MS, agrees, editAnswered, intendEdit, pendingEdit } from "../src/lib/pending-edits.js";

/**
 * A correction drawn when it is saved, not when the mirror reads it back (2026-10-09): offline on the
 * desktop app that was however long the outbox held the call, while the box had already let go of it.
 */
describe("whether the mirror has caught up with a correction", () => {
    const intent = { text: "fixed", before: "fixd", editedAt: "" };

    it("has not while the row still says what it said", () => {
        expect(agrees(intent, "fixd", "")).toBe(false);
    });

    it("has not when only the stamp moved — the words are read a moment after it", () => {
        expect(agrees(intent, "fixd", "2026-10-09T12:00:00Z")).toBe(false);
    });

    it("has once the stamp moved and the words did too, whatever RocketChat made of them", () => {
        expect(agrees(intent, "*fixed*", "2026-10-09T12:00:00Z")).toBe(true);
    });

    it("has when the row already says exactly what was saved", () => {
        expect(agrees(intent, "fixed", "")).toBe(true);
    });

    it("tells a second edit from the first by the stamp the intent was saved against", () => {
        const again = { text: "fixed twice", before: "fixed", editedAt: "2026-10-09T12:00:00Z" };
        expect(agrees(again, "fixed", "2026-10-09T12:00:00Z")).toBe(false);
        expect(agrees(again, "fixed twice", "2026-10-09T12:05:00Z")).toBe(true);
    });
});

describe("a correction laid over the mirror's text", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("is drawn from the moment it is saved", () => {
        intendEdit("m1", { text: "new words", before: "old words", editedAt: "" });
        const shown = pendingEdit("m1", "old words", "");
        expect(shown?.text).toBe("new words");
        expect(shown?.at).toMatch(/^\d{4}-/);
        expect(shown?.state).toBe("sending");
    });

    it("stays while the outbox holds the call, for as long as it does", () => {
        vi.useFakeTimers();
        intendEdit("m2", { text: "queued", before: "was", editedAt: "" });
        editAnswered("m2", "queued");
        vi.advanceTimersByTime(UNMIRRORED_MS * 10);
        expect(pendingEdit("m2", "was", "")?.state).toBe("queued");
    });

    it("gives way to the mirror once it agrees", async () => {
        intendEdit("m3", { text: "agreed", before: "was", editedAt: "" });
        editAnswered("m3", "delivered");
        expect(pendingEdit("m3", "agreed", "2026-10-09T12:00:00Z")).toBeUndefined();
        await Promise.resolve();
        // Let go of, so a later change upstream is drawn as the mirror says it.
        expect(pendingEdit("m3", "changed by someone else's client", "2026-10-09T12:01:00Z")).toBeUndefined();
    });

    it("gives the mirror a while after delivery, and no longer", () => {
        vi.useFakeTimers();
        intendEdit("m4", { text: "never mirrored", before: "was", editedAt: "" });
        editAnswered("m4", "delivered");
        vi.advanceTimersByTime(UNMIRRORED_MS - 1);
        expect(pendingEdit("m4", "was", "")?.text).toBe("never mirrored");
        vi.advanceTimersByTime(1);
        expect(pendingEdit("m4", "was", "")).toBeUndefined();
    });

    it("goes at once when the server refused it", () => {
        intendEdit("m5", { text: "refused", before: "was", editedAt: "" });
        editAnswered("m5", "failed");
        expect(pendingEdit("m5", "was", "")).toBeUndefined();
    });

    it("is replaced by a second correction of the same message", () => {
        intendEdit("m6", { text: "first", before: "was", editedAt: "" });
        intendEdit("m6", { text: "second", before: "was", editedAt: "" });
        expect(pendingEdit("m6", "was", "")?.text).toBe("second");
    });
});
