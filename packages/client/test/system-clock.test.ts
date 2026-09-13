import { describe, expect, it } from "vitest";
import { clockLocale, formattingLocale, installDefaultLocale } from "../src/lib/system-clock";

/**
 * The desktop app's clock (`lib/system-clock.ts`): which locale is chosen, and that choosing it changes
 * the default everywhere a date is formatted without naming one — and nowhere that names one.
 */
describe("the system clock", () => {
    it("keeps the app's language and takes the region and hour cycle from the system", () => {
        expect(clockLocale("en-US", { locale: "de-DE", hourCycle: "h23" })).toBe("en-DE-u-hc-h23");
        expect(clockLocale("en-US", { locale: "en-US", hourCycle: "h23" })).toBe("en-US-u-hc-h23");
        expect(clockLocale("en-US", { locale: "de-DE" })).toBe("en-DE");
    });

    it("says nothing when the system said nothing, or nonsense", () => {
        expect(clockLocale("en-US", undefined)).toBeUndefined();
        expect(clockLocale("en-US", {})).toBeUndefined();
        expect(clockLocale("en-US", { locale: "not a locale!!" })).toBeUndefined();
    });

    it("changes the default for every formatter, and leaves a named locale alone", () => {
        const at = new Date(Date.UTC(2026, 7, 18, 19, 35, 49));
        const time = { hour: "2-digit", minute: "2-digit", timeZone: "UTC" } as const;
        // What the renderer did before: a US default is a 12-hour clock.
        expect(at.toLocaleTimeString("en-US", time)).toMatch(/PM/);

        installDefaultLocale("en-US-u-hc-h23");

        expect(formattingLocale()).toBe("en-US-u-hc-h23");
        expect(at.toLocaleTimeString(undefined, time)).toBe("19:35");
        expect(at.toLocaleString(undefined, { ...time, day: "numeric", month: "numeric" })).not.toMatch(/PM/);
        expect(new Intl.DateTimeFormat(undefined, time).format(at)).toBe("19:35");
        expect(Intl.DateTimeFormat(undefined, time).format(at)).toBe("19:35");
        expect(new Intl.DateTimeFormat([], time).format(at)).toBe("19:35");
        expect(new Intl.DateTimeFormat(undefined, time)).toBeInstanceOf(Intl.DateTimeFormat);
        // A call that asked for a locale gets that locale.
        expect(at.toLocaleTimeString("en-US", time)).toMatch(/PM/);
        expect(new Intl.DateTimeFormat("en-US", time).format(at)).toMatch(/PM/);
    });
});
