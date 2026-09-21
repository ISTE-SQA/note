import { describe, expect, it } from "vitest";
import { dayLabel } from "../src/lib/config.js";

/**
 * The divider above the first message of a day. A room that has been running for years puts the same
 * weekday and month on screen more than once, so a day outside the current year has to say which one.
 */

function at(year: number, month: number, day: number): string {
    return new Date(year, month - 1, day, 12, 0, 0).toISOString();
}

describe("dayLabel", () => {
    it("names today and yesterday rather than dating them", () => {
        const now = new Date();
        const yesterday = new Date(now);
        yesterday.setDate(now.getDate() - 1);
        expect(dayLabel(now.toISOString())).toBe("Today");
        expect(dayLabel(yesterday.toISOString())).toBe("Yesterday");
    });

    it("leaves the year off a day in the current year", () => {
        const year = new Date().getFullYear();
        expect(dayLabel(at(year, 6, 3))).not.toContain(String(year));
    });

    it("carries the year on a day from an earlier year", () => {
        const year = new Date().getFullYear() - 2;
        const label = dayLabel(at(year, 6, 3));
        expect(label).toContain(String(year));
    });

    it("carries the year on a day from a later year", () => {
        const year = new Date().getFullYear() + 2;
        expect(dayLabel(at(year, 6, 3))).toContain(String(year));
    });

    it("says nothing for a stamp it cannot read", () => {
        expect(dayLabel("")).toBe("");
        expect(dayLabel("not a date")).toBe("");
    });
});
