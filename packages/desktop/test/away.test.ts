import { describe, expect, it } from "vitest";
import { socketHeld, type AwayState } from "../src/away.js";

/** The socket while the Android app is off the screen (ADR 0211). */
const front: AwayState = { away: false, allowed: true, passing: false };
const away: AwayState = { ...front, away: true };

describe("socketHeld", () => {
    it("holds nothing while the app is in front", () => {
        expect(socketHeld(front)).toBe(false);
    });

    it("puts the socket down at once when the app leaves the screen", () => {
        expect(socketHeld(away)).toBe(true);
    });

    it("puts it down on a metered connection the person has not allowed", () => {
        expect(socketHeld({ ...away, allowed: false })).toBe(true);
    });

    it("lets a pass have it", () => {
        expect(socketHeld({ ...away, passing: true })).toBe(false);
    });
});
