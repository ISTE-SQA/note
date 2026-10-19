// @vitest-environment jsdom
import { clearOpenTraces, finishOpenTrace, openMark, openTraces, startOpenTrace } from "@/lib/open-trace";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * What an open does after it is shown. A mail is drawn before its row is found in the list, and that
 * search was lost from the trace — or, still running when the next notification was opened, recorded
 * under that one (exported opens, 2026-10-19).
 */
afterEach(() => {
    clearOpenTraces();
    vi.useRealTimers();
});

describe("marks after an open ended", () => {
    it("are kept with the open they followed", () => {
        startOpenTrace("system", "a");
        openMark("mail: conversation drawn");
        finishOpenTrace("shown");
        openMark("mail: list read again", { missing: true, rows: 200 });

        const [trace] = openTraces();
        expect(trace?.marks.at(-1)?.name).toBe("shown");
        expect(trace?.after?.map((mark) => mark.name)).toEqual(["mail: list read again"]);
        expect(trace?.after?.[0]?.detail).toEqual({ missing: true, rows: 200 });
    });

    it("stop once the next open starts, which takes its own", () => {
        startOpenTrace("system", "a");
        finishOpenTrace("shown");
        startOpenTrace("list", "b");
        openMark("b's");
        finishOpenTrace("shown");

        const [second, first] = openTraces();
        expect(first?.after).toBeUndefined();
        expect(second?.marks.map((mark) => mark.name)).toContain("b's");
    });

    it("stop after a while", () => {
        vi.useFakeTimers();
        startOpenTrace("system", "a");
        finishOpenTrace("shown");
        vi.advanceTimersByTime(31_000);
        openMark("much later");
        expect(openTraces()[0]?.after).toBeUndefined();
    });
});
