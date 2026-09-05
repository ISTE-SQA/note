import { describe, expect, it } from "vitest";
import { eventConfig, occurrenceOf, occurrencesIn, readEvent, type EventFields } from "../src/lib/model.js";
import { isOverride, movedFrom, overrideFields, spanOf, splitPlan } from "../src/lib/series.js";

/**
 * One occurrence of a series, changed (ADR 0119).
 *
 * The two gestures, and the arithmetic under each: an exception, which is a second event that
 * replaces one occurrence, and a split, which stops the series before an occurrence and starts a
 * second one at it. Every date is local — `at(2026, 8, 20, 10)` — for the reason
 * `recurrence.test.ts` gives: the fields of an event are local, and an ISO string in a test is a test
 * that passes in one time zone.
 *
 * The split cases are the ones that are easy to get subtly wrong and impossible to notice: a `COUNT`
 * that has to be divided between the two halves rather than copied, an `UNTIL` that must land
 * *before* the seam and not on it, and the exceptions and skips that have to end up on the right side
 * of it.
 */

const at = (year: number, month: number, day: number, hour = 0, minute = 0): Date =>
    new Date(year, month - 1, day, hour, minute, 0, 0);

function series(overrides: Partial<EventFields> = {}): EventFields {
    return readEvent({
        start: at(2026, 8, 6, 10).toISOString(),
        end: at(2026, 8, 6, 11).toISOString(),
        recurrence: "FREQ=WEEKLY;BYDAY=TH",
        ...overrides
    });
}

/** The occurrence of `fields` that begins at `start`, exactly as the views compute it. */
function occurrenceAt(fields: EventFields, start: Date): EventFields {
    return occurrenceOf(fields, start, spanOf(fields));
}

const starts = (fields: EventFields, from: Date, to: Date, except: string[] = []): string[] =>
    occurrencesIn(fields, from, to, except).map((one) => new Date(one.start).toISOString());

describe("an exception", () => {
    it("is this occurrence, with the rule taken off it", () => {
        const parent = series();
        const one = overrideFields({
            series: parent,
            occurrence: occurrenceAt(parent, at(2026, 8, 20, 10)),
            seriesUid: "the-series"
        });

        expect(isOverride(one)).toBe(true);
        expect(one.recurrence).toBe("");
        expect(one.exdates).toEqual([]);
        expect(one.start).toBe(at(2026, 8, 20, 10).toISOString());
        expect(one.end).toBe(at(2026, 8, 20, 11).toISOString());
    });

    it("names the occurrence it replaces, and keeps naming it after it moves", () => {
        const parent = series();
        const one = overrideFields({
            series: parent,
            occurrence: occurrenceAt(parent, at(2026, 8, 20, 10)),
            seriesUid: "the-series"
        });

        // Moved to the Friday afternoon, which is the whole point of the feature.
        const moved = { ...one, start: at(2026, 8, 21, 15).toISOString(), end: at(2026, 8, 21, 16).toISOString() };

        // The answer to "what happened to Thursday" is still Thursday. Storing where it *ended up*
        // would lose the question the second time somebody moves it.
        expect(moved.recurrenceId).toBe(at(2026, 8, 20, 10).toISOString());
    });

    it("quotes the series' identity, because that is what matches it to the meeting", () => {
        const theirs = series({ uid: "40f1e2@outlook.com" });
        expect(
            overrideFields({
                series: theirs,
                occurrence: occurrenceAt(theirs, at(2026, 8, 20, 10)),
                seriesUid: theirs.uid
            }).uid
        ).toBe("40f1e2@outlook.com");
    });

    it("brings the guest list and leaves the correspondence behind", () => {
        const parent = series({
            invitees: [
                {
                    channel: "mail",
                    address: "ada@example.com",
                    name: "Ada",
                    providerId: "",
                    sentAt: "2026-08-01T09:00:00.000Z",
                    messageId: "<1@example.com>",
                    partstat: "ACCEPTED"
                }
            ]
        });
        const one = overrideFields({
            series: parent,
            occurrence: occurrenceAt(parent, at(2026, 8, 20, 10)),
            seriesUid: "the-series"
        });

        expect(one.invitees).toHaveLength(1);
        // Who is invited is a fact about the meeting; what was sent is a fact about a message, and no
        // message about this occurrence has gone out yet.
        expect(one.invitees[0]?.sentAt).toBeUndefined();
        expect(one.invitees[0]?.messageId).toBeUndefined();
        // What they said about the meeting stands: having one of them moved is not un-accepting it.
        expect(one.invitees[0]?.partstat).toBe("ACCEPTED");
    });

    it("takes the occurrence out of the rule without an EXDATE", () => {
        const parent = series();
        const skipped = at(2026, 8, 20, 10).toISOString();

        expect(starts(parent, at(2026, 8, 1), at(2026, 9, 1), [skipped])).toEqual([
            at(2026, 8, 6, 10).toISOString(),
            at(2026, 8, 13, 10).toISOString(),
            at(2026, 8, 27, 10).toISOString()
        ]);
        // And the series itself is untouched: the exception is a container, not an edit.
        expect(parent.exdates).toEqual([]);
    });

    it("matches an occurrence a foreign client named to the minute", () => {
        const parent = series();
        // What Outlook writes for the same occurrence: seconds, and its own idea of the zone.
        const theirs = new Date(at(2026, 8, 20, 10).getTime() + 42_000).toISOString();

        expect(starts(parent, at(2026, 8, 1), at(2026, 9, 1), [theirs])).not.toContain(
            at(2026, 8, 20, 10).toISOString()
        );
    });

    it("is not confused with an event that simply happens once", () => {
        expect(isOverride(readEvent({ start: at(2026, 8, 20, 10).toISOString() }))).toBe(false);
    });
});

describe("splitting a series", () => {
    const now = at(2026, 8, 10, 9);

    it("stops the master the moment before the seam, and starts the tail at it", () => {
        const parent = series();
        const seam = at(2026, 8, 20, 10);
        const plan = splitPlan({
            series: parent,
            occurrence: occurrenceAt(parent, seam),
            at: seam,
            overrides: [],
            now
        });

        expect(plan).toBeDefined();
        // `UNTIL` is inclusive, so it has to be *before* the occurrence rather than on it — one second,
        // because iCalendar's own stamps have no milliseconds and a millisecond rounds back onto it.
        expect(plan!.master.recurrence).toContain("UNTIL=");
        expect(starts(plan!.master, at(2026, 8, 1), at(2026, 9, 1))).toEqual([
            at(2026, 8, 6, 10).toISOString(),
            at(2026, 8, 13, 10).toISOString()
        ]);
        expect(starts(plan!.tail, at(2026, 8, 1), at(2026, 9, 1))).toEqual([
            at(2026, 8, 20, 10).toISOString(),
            at(2026, 8, 27, 10).toISOString()
        ]);
    });

    it("divides a COUNT rather than copying it", () => {
        const parent = series({ recurrence: "FREQ=WEEKLY;BYDAY=TH;COUNT=6" });
        const seam = at(2026, 8, 20, 10);
        const plan = splitPlan({
            series: parent,
            occurrence: occurrenceAt(parent, seam),
            at: seam,
            overrides: [],
            now
        });

        // Two before the seam, four from it on. Copied, the meeting would happen ten times.
        expect(plan!.master.recurrence).toContain("COUNT=2");
        expect(plan!.tail.recurrence).toContain("COUNT=4");
        expect(plan!.master.recurrence).not.toContain("UNTIL");
    });

    it("gives the tail an identity of its own", () => {
        const parent = series({ uid: "already-sent", sequence: 3 });
        const seam = at(2026, 8, 20, 10);
        const plan = splitPlan({
            series: parent,
            occurrence: occurrenceAt(parent, seam),
            at: seam,
            overrides: [],
            now
        });

        // Two series under one `UID` is the second one superseding the first in every calendar that
        // receives them — the whole meeting replaced by half of it.
        expect(plan!.tail.uid).toBe("");
        expect(plan!.tail.sequence).toBe(0);
        expect(plan!.tail.recurrenceId).toBe("");
        // Both halves have moved as far as the guests are concerned.
        expect(plan!.master.changedAt).toBe(now.toISOString());
        expect(plan!.tail.changedAt).toBe(now.toISOString());
    });

    it("puts the skips and the exceptions on the side of the seam they fall", () => {
        const before = at(2026, 8, 13, 10).toISOString();
        const after = at(2026, 8, 27, 10).toISOString();
        const parent = series({ exdates: [before, after] });
        const seam = at(2026, 8, 20, 10);

        const plan = splitPlan({
            series: parent,
            occurrence: occurrenceAt(parent, seam),
            at: seam,
            overrides: [before, after],
            now
        });

        expect(plan!.master.exdates).toEqual([before]);
        expect(plan!.tail.exdates).toEqual([after]);
        // The exceptions keep their stamps and change parent: a `RECURRENCE-ID` is a moment, not a
        // position in a series.
        expect(plan!.moved).toEqual([after]);
    });

    it("refuses at the first occurrence, where a split is really an edit of the series", () => {
        const parent = series();
        const seam = at(2026, 8, 6, 10);
        expect(
            splitPlan({ series: parent, occurrence: occurrenceAt(parent, seam), at: seam, overrides: [], now })
        ).toBeUndefined();
    });

    it("refuses a rule it cannot expand, rather than editing one it cannot read", () => {
        const parent = series({ recurrence: "FREQ=SECONDLY;INTERVAL=30" });
        const seam = at(2026, 8, 20, 10);
        expect(
            splitPlan({ series: parent, occurrence: occurrenceAt(parent, seam), at: seam, overrides: [], now })
        ).toBeUndefined();
    });

    it("splits an all-day series on days rather than on seconds", () => {
        const parent = readEvent({
            start: "2026-08-06",
            end: "2026-08-06",
            allDay: true,
            recurrence: "FREQ=WEEKLY;BYDAY=TH"
        });
        const seam = at(2026, 8, 20);
        const plan = splitPlan({
            series: parent,
            occurrence: occurrenceAt(parent, seam),
            at: seam,
            overrides: [],
            now
        });

        // A date, not an instant: an all-day series' occurrences are days, and an `UNTIL` with a time
        // in it is compared against midnight.
        expect(plan!.master.recurrence).toContain("UNTIL=20260819");
        expect(plan!.tail.start).toBe("2026-08-20");
    });

    it("survives a round trip through the config it will be stored in", () => {
        const parent = series();
        const seam = at(2026, 8, 20, 10);
        const one = overrideFields({
            series: parent,
            occurrence: occurrenceAt(parent, seam),
            seriesUid: "the-series"
        });

        expect(readEvent(eventConfig(one)).recurrenceId).toBe(one.recurrenceId);
    });
});

describe("what the banner says", () => {
    const parent = () =>
        readEvent({
            start: at(2026, 8, 6, 10).toISOString(),
            end: at(2026, 8, 6, 11).toISOString(),
            recurrence: "FREQ=WEEKLY;BYDAY=TH"
        });

    it("says nothing about a move for an exception that has not moved", () => {
        const series = parent();
        const one = overrideFields({
            series,
            occurrence: occurrenceAt(series, at(2026, 8, 20, 10)),
            seriesUid: "the-series"
        });
        // Minted and untouched: `start` and `recurrenceId` are the same moment by two code paths, and
        // "moved from Thursday 10:00" on an appointment drawn at Thursday 10:00 is worse than silence.
        expect(movedFrom(one, "en-GB")).toBe("");
    });

    it("says where it was once it has actually moved", () => {
        const series = parent();
        const one = overrideFields({
            series,
            occurrence: occurrenceAt(series, at(2026, 8, 20, 10)),
            seriesUid: "the-series"
        });
        const moved = {
            ...one,
            start: at(2026, 8, 21, 15).toISOString(),
            end: at(2026, 8, 21, 16).toISOString()
        };

        expect(movedFrom(moved, "en-GB")).toContain("20");
        expect(movedFrom(moved, "en-GB")).not.toBe("");
    });

    it("says nothing at all for an ordinary appointment", () => {
        expect(movedFrom(readEvent({ start: at(2026, 8, 20, 10).toISOString() }), "en-GB")).toBe("");
    });
});
