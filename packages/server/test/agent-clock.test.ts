import { describe, expect, it } from "vitest";
import { clockBlock, usableTimeZone } from "../src/agent/clock.js";

describe("clockBlock", () => {
    // 23:30 UTC on 10 November is already the 11th in Berlin — the case a server clock gets wrong.
    const late = new Date("2026-11-10T23:30:00Z");

    it("states the date and time in the person's zone, not the server's", () => {
        const text = clockBlock(late, "Europe/Berlin");
        expect(text).toContain("Wednesday, 11 November 2026");
        expect(text).toContain("00:30");
        expect(text).toContain("Europe/Berlin");
        expect(text).toContain("UTC+01:00");
        expect(text).toContain("2026-11-11");
    });

    it("follows daylight saving", () => {
        expect(clockBlock(new Date("2026-07-01T12:00:00Z"), "Europe/Berlin")).toContain("UTC+02:00");
    });

    it("says UTC and that the zone is unknown when none was reported", () => {
        const text = clockBlock(late, undefined);
        expect(text).toContain("Tuesday, 10 November 2026");
        expect(text).toContain("23:30 UTC");
        expect(text).toContain("not known");
    });

    it("treats a zone this runtime cannot format in as unknown", () => {
        expect(usableTimeZone("Mars/Olympus_Mons")).toBeNull();
        expect(clockBlock(late, "Mars/Olympus_Mons")).toContain("not known");
        expect(usableTimeZone("UTC")).toBe("UTC");
    });
});
