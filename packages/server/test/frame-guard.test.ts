import { PRESENCE_STATE_CHARS, presenceUpdateSchema } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { BadFrames, PresenceBudget, byteLengthOf, requestIdOf } from "../src/ws/frame-guard.js";

/** The socket's per-frame bounds (security review 2026-12-14, H1 and M7), without a socket. */

describe("the presence budget", () => {
    it("lets the shell's own rate through and drops a flood", () => {
        const budget = new PresenceBudget();
        const start = Date.now();
        // A caret at the shell's throttle, 20 a second, for ten seconds: all of it passes.
        for (let at = 0; at < 200; at += 1) {
            expect(budget.spend(300, start + at * 50)).toBe(true);
        }
        // A thousand frames in the same millisecond: the burst passes and the rest is dropped.
        const later = start + 20_000;
        const passed = Array.from({ length: 1000 }, () => budget.spend(300, later)).filter(Boolean).length;
        expect(passed).toBe(80);
    });

    it("bounds bytes as well as frames", () => {
        const budget = new PresenceBudget();
        const now = Date.now();
        const passed = Array.from({ length: 40 }, () => budget.spend(60 * 1024, now)).filter(Boolean).length;
        expect(passed).toBe(17);
    });
});

describe("a presence state", () => {
    const frame = (state: Record<string, unknown>) => ({
        channel: "presence",
        type: "awareness",
        containerId: "01a00000-0000-7000-8000-0000000000aa",
        state
    });

    it("is refused past its size", () => {
        expect(presenceUpdateSchema.safeParse(frame({ drawing: "x".repeat(32 * 1024) })).success).toBe(true);
        expect(presenceUpdateSchema.safeParse(frame({ drawing: "x".repeat(PRESENCE_STATE_CHARS) })).success).toBe(
            false
        );
    });
});

describe("a frame too large to parse", () => {
    it("is measured whichever shape it came in, and named when it is a request", () => {
        const text = JSON.stringify({ channel: "system", type: "request", id: "req-abcdefgh", op: "containerCreate" });
        expect(byteLengthOf(Buffer.from(text))).toBe(text.length);
        expect(byteLengthOf([Buffer.from("ab"), Buffer.from("cde")])).toBe(5);
        expect(requestIdOf(Buffer.from(text))).toBe("req-abcdefgh");
        expect(requestIdOf(Buffer.from(`[${text}]`))).toBeUndefined();
    });

    it("closes a socket only past a handful of them in a minute", () => {
        const bad = new BadFrames();
        const now = Date.now();
        for (let at = 0; at < 8; at += 1) {
            expect(bad.add(now)).toBe(false);
        }
        expect(bad.add(now)).toBe(true);
        expect(bad.add(now + 61_000)).toBe(false);
    });
});
