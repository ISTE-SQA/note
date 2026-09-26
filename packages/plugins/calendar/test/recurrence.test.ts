import { describe, expect, it } from "vitest";
import { describeRule, expand, parseRule, writeRule } from "../src/lib/recurrence.js";
import { occurrencesIn, readEvent } from "../src/lib/model.js";

/**
 * Repeating events (ADR 0029).
 *
 * The cases are the ones a calendar is actually made of — a weekly meeting, a fortnightly one, the
 * third Thursday, the last Friday, a series that ends — plus the three that break naive
 * implementations: a monthly rule on the 31st, a `COUNT` that has to be counted from the beginning
 * even when the window is years later, and an occurrence somebody has skipped.
 *
 * Every date here is local, because that is what an event's fields are: `new Date(2026, 7, 20, 14)`
 * rather than an ISO string, so the tests say the same thing in every zone the machine might be in.
 */

const at = (year: number, month: number, day: number, hour = 0, minute = 0): Date =>
    new Date(year, month - 1, day, hour, minute, 0, 0);

/** The days an expansion landed on, as `YYYY-MM-DD HH:mm`, which is what a failure should print. */
function days(dates: Date[]): string[] {
    return dates.map(
        (date) =>
            `${date.getFullYear()}-${`${date.getMonth() + 1}`.padStart(2, "0")}-${`${date.getDate()}`.padStart(2, "0")} ` +
            `${`${date.getHours()}`.padStart(2, "0")}:${`${date.getMinutes()}`.padStart(2, "0")}`
    );
}

function ruleFor(text: string) {
    const rule = parseRule(text);
    if (!rule) {
        throw new Error(`not a rule: ${text}`);
    }
    return rule;
}

describe("reading a rule", () => {
    it("reads the parts it can expand", () => {
        expect(ruleFor("FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH;COUNT=8")).toMatchObject({
            freq: "WEEKLY",
            interval: 2,
            byDay: ["TU", "TH"],
            count: 8
        });
    });

    it("keeps the parts it cannot, so a round trip loses nothing", () => {
        // A rule from somebody else's Outlook. This expansion ignores `BYSETPOS`, and writing the
        // rule back without it would silently turn "the last working day" into "every working day".
        const rule = ruleFor("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1");
        expect(rule.unknown).toEqual(["BYSETPOS=-1"]);
        expect(writeRule(rule)).toBe("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1");
    });

    it("is not a rule when the frequency is one this cannot expand", () => {
        // Answering "daily" for `SECONDLY` would draw an event that does not happen.
        expect(parseRule("FREQ=SECONDLY;INTERVAL=30")).toBeUndefined();
        expect(parseRule("INTERVAL=2")).toBeUndefined();
    });
});

describe("expanding a rule", () => {
    it("repeats weekly on the day the event starts", () => {
        const start = at(2026, 8, 20, 14, 0); // a Thursday
        const found = expand(ruleFor("FREQ=WEEKLY"), start, at(2026, 8, 1), at(2026, 9, 15));

        expect(days(found)).toEqual(["2026-08-20 14:00", "2026-08-27 14:00", "2026-09-03 14:00", "2026-09-10 14:00"]);
    });

    it("does not go back before the event's own start", () => {
        // The rule describes the set the first occurrence belongs to; there is nothing before it.
        const found = expand(ruleFor("FREQ=DAILY"), at(2026, 8, 20, 9), at(2026, 8, 1), at(2026, 8, 23));
        expect(days(found)).toEqual(["2026-08-20 09:00", "2026-08-21 09:00", "2026-08-22 09:00"]);
    });

    it("counts from the beginning, however far away the window is", () => {
        // The trap: skipping ahead to the window is what makes this fast, and `COUNT` is the one
        // thing that cannot be answered without walking from the start.
        const found = expand(ruleFor("FREQ=WEEKLY;COUNT=3"), at(2026, 1, 1, 10), at(2026, 6, 1), at(2027, 1, 1));
        expect(days(found)).toEqual([]);
    });

    it("stops at UNTIL, inclusive", () => {
        const found = expand(
            ruleFor("FREQ=WEEKLY;UNTIL=20260903T235959Z"),
            at(2026, 8, 20, 14),
            at(2026, 8, 1),
            at(2026, 10, 1)
        );
        expect(days(found).at(-1)).toBe("2026-09-03 14:00");
    });

    it("repeats every other week", () => {
        const found = expand(ruleFor("FREQ=WEEKLY;INTERVAL=2"), at(2026, 8, 20, 14), at(2026, 8, 1), at(2026, 10, 1));
        expect(days(found)).toEqual(["2026-08-20 14:00", "2026-09-03 14:00", "2026-09-17 14:00"]);
    });

    it("repeats on several weekdays", () => {
        const found = expand(
            ruleFor("FREQ=WEEKLY;BYDAY=MO,WE"),
            at(2026, 8, 17, 9), // a Monday
            at(2026, 8, 17),
            at(2026, 8, 25)
        );
        expect(days(found)).toEqual(["2026-08-17 09:00", "2026-08-19 09:00", "2026-08-24 09:00"]);
    });

    it("repeats on the third Thursday of the month", () => {
        const found = expand(ruleFor("FREQ=MONTHLY;BYDAY=3TH"), at(2026, 8, 20, 16), at(2026, 8, 1), at(2026, 11, 1));
        expect(days(found)).toEqual(["2026-08-20 16:00", "2026-09-17 16:00", "2026-10-15 16:00"]);
    });

    it("repeats on the last Friday of the month", () => {
        const found = expand(ruleFor("FREQ=MONTHLY;BYDAY=-1FR"), at(2026, 8, 28, 12), at(2026, 8, 1), at(2026, 11, 1));
        expect(days(found)).toEqual(["2026-08-28 12:00", "2026-09-25 12:00", "2026-10-30 12:00"]);
    });

    it("skips a month that has no such day", () => {
        // Monthly on the 31st: February has no 31st, and inventing 3 March for it is what
        // `new Date(2026, 1, 31)` does if nobody checks.
        const found = expand(ruleFor("FREQ=MONTHLY"), at(2026, 1, 31, 9), at(2026, 1, 1), at(2026, 5, 1));
        expect(days(found)).toEqual(["2026-01-31 09:00", "2026-03-31 09:00"]);
    });

    it("repeats yearly on the same day", () => {
        const found = expand(ruleFor("FREQ=YEARLY"), at(2026, 3, 14, 8), at(2026, 1, 1), at(2029, 1, 1));
        expect(days(found)).toEqual(["2026-03-14 08:00", "2027-03-14 08:00", "2028-03-14 08:00"]);
    });

    it("keeps the wall-clock time across a daylight-saving change", () => {
        // A 09:00 standup is at 09:00 in October and at 09:00 in November, whatever the clocks did in
        // between. Adding seven days' worth of milliseconds is what gets this wrong.
        const found = expand(ruleFor("FREQ=WEEKLY"), at(2026, 10, 20, 9), at(2026, 10, 1), at(2026, 11, 15));
        expect(days(found).every((day) => day.endsWith("09:00"))).toBe(true);
    });
});

describe("an event's occurrences", () => {
    const weekly = readEvent({
        start: at(2026, 8, 20, 14).toISOString(),
        end: at(2026, 8, 20, 15).toISOString(),
        recurrence: "FREQ=WEEKLY"
    });

    it("carries the length of the event into every occurrence", () => {
        const found = occurrencesIn(weekly, at(2026, 8, 20), at(2026, 9, 5));
        expect(found).toHaveLength(3);
        for (const occurrence of found) {
            expect(new Date(occurrence.end).getTime() - new Date(occurrence.start).getTime()).toBe(3_600_000);
        }
    });

    it("leaves out an occurrence somebody has skipped", () => {
        const skipped = { ...weekly, exdates: [at(2026, 8, 27, 14).toISOString()] };
        const found = occurrencesIn(skipped, at(2026, 8, 20), at(2026, 9, 5));
        expect(days(found.map((occurrence) => new Date(occurrence.start)))).toEqual([
            "2026-08-20 14:00",
            "2026-09-03 14:00"
        ]);
    });

    it("matches an EXDATE that another client wrote with different seconds", () => {
        // Outlook writes `EXDATE` in whatever form it wrote `DTSTART`, and two forms of the same
        // occurrence differ in the seconds. Matching exactly is how an exception silently does nothing.
        const skipped = { ...weekly, exdates: [new Date(at(2026, 8, 27, 14).getTime() + 43_000).toISOString()] };
        expect(occurrencesIn(skipped, at(2026, 8, 25), at(2026, 8, 30))).toHaveLength(0);
    });

    it("hands back occurrences that do not themselves repeat", () => {
        // The bug this pins was invisible to every other test here and obvious on screen: an
        // occurrence that kept the rule is a series seeded at its own start, so `occursOn` said yes
        // for every later week and the month grid filled up in a triangle — one chip on the first
        // Thursday, two on the second, three on the third.
        const found = occurrencesIn(weekly, at(2026, 8, 20), at(2026, 9, 20));
        expect(found.map((occurrence) => occurrence.recurrence)).toEqual(["", "", "", "", ""]);
        for (const occurrence of found) {
            expect(occurrencesIn(occurrence, at(2026, 8, 20), at(2026, 9, 20))).toHaveLength(1);
        }
    });

    it("answers with the event itself when it does not repeat", () => {
        const once = readEvent({ start: at(2026, 8, 20, 14).toISOString(), end: at(2026, 8, 20, 15).toISOString() });
        expect(occurrencesIn(once, at(2026, 8, 1), at(2026, 9, 1))).toEqual([once]);
        expect(occurrencesIn(once, at(2026, 9, 1), at(2026, 10, 1))).toEqual([]);
    });

    it("draws the first occurrence of a rule it cannot read, rather than nothing", () => {
        const odd = readEvent({
            start: at(2026, 8, 20, 14).toISOString(),
            end: at(2026, 8, 20, 15).toISOString(),
            recurrence: "FREQ=SECONDLY;INTERVAL=30"
        });
        expect(occurrencesIn(odd, at(2026, 8, 1), at(2026, 9, 1))).toHaveLength(1);
    });
});

describe("describing a rule", () => {
    it("says what it means, in words", () => {
        const start = at(2026, 8, 20, 14);
        expect(describeRule(ruleFor("FREQ=WEEKLY"), "en-GB", start)).toBe("Every week on Thu");
        expect(describeRule(ruleFor("FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH"), "en-GB", start)).toBe(
            "Every 2 weeks on Tue, Thu"
        );
        expect(describeRule(ruleFor("FREQ=MONTHLY;BYDAY=3TH"), "en-GB", start)).toBe("Every month on the third Thu");
        expect(describeRule(ruleFor("FREQ=DAILY;COUNT=5"), "en-GB", start)).toBe("Every day 5 times");
    });
});
