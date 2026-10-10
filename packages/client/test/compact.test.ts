import { describe, expect, it } from "vitest";
import { phoneLayout } from "@/state/compact";

/**
 * Which shell is drawn: the phone's screens or the desktop's panes (ADR 0210).
 *
 * The case that made this a rule of its own: the Android app turned on its side is wider than the
 * breakpoint, and swapping shells there unmounted a playing video — inline it started over, and in
 * full screen it left full screen (reported 2026-10-10).
 */
describe("phoneLayout", () => {
    it("is the phone's below the breakpoint, in a browser", () => {
        expect(phoneLayout({ narrow: true, desktopWindow: false, phoneScreen: false })).toBe(true);
        expect(phoneLayout({ narrow: false, desktopWindow: false, phoneScreen: false })).toBe(false);
    });

    it("stays the phone's on a phone turned sideways, however wide that is", () => {
        expect(phoneLayout({ narrow: false, desktopWindow: false, phoneScreen: true })).toBe(true);
    });

    it("is never the phone's in a desktop window, however narrow", () => {
        expect(phoneLayout({ narrow: true, desktopWindow: true, phoneScreen: false })).toBe(false);
    });
});
