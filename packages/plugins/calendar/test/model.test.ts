import {
    allDayRange,
    compareEvents,
    dayPlacement,
    defaultFields,
    emptyFields,
    endsAt,
    eventConfig,
    eventToText,
    formatDay,
    formatTime,
    formatWhen,
    fromDayAndTime,
    isCancelled,
    layOutDay,
    layOutWeek,
    monthGrid,
    movedToToday,
    occursOn,
    readEvent,
    snapTime,
    startOfWeek,
    startsAt,
    timedRange,
    weekDays,
    type EventFields
} from "../src/lib/model.js";
import { describe, expect, it } from "vitest";

/**
 * The date arithmetic, which is the part of a calendar that is wrong in ways nobody notices for a
 * month. Every case here is one that a naive implementation gets wrong: the day an event ends on,
 * the week that starts on a Sunday, the month grid that changes height, and — twice — `Date`'s
 * habit of answering in UTC when it was asked about a local day.
 */

const timed = (start: string, end: string): EventFields => ({ ...emptyFields, start, end });
const allDay = (start: string, end = start): EventFields => ({ ...emptyFields, allDay: true, start, end });

describe("reading and writing fields", () => {
    it("fills in an end an hour after the start when there is none", () => {
        const fields = readEvent({ start: "2026-08-20T12:00:00.000Z" });
        expect(fields.end).toBe("2026-08-20T13:00:00.000Z");
    });

    it("repairs an end that precedes its start rather than drawing a negative block", () => {
        const fields = readEvent({ start: "2026-08-20T12:00:00.000Z", end: "2026-08-20T09:00:00.000Z" });
        expect(fields.end).toBe("2026-08-20T13:00:00.000Z");
    });

    it("survives a container with no config at all", () => {
        const fields = readEvent(null, new Date(2026, 7, 20, 9, 30));
        expect(fields.start).toBe(new Date(2026, 7, 20, 10, 0, 0, 0).toISOString());
        expect(fields.allDay).toBe(false);
    });

    it("keeps an all-day event on dates", () => {
        const fields = readEvent({ start: "2026-08-20", allDay: true });
        expect(fields.end).toBe("2026-08-20");
    });

    it("round-trips through config", () => {
        const fields = readEvent({ start: "2026-08-20", end: "2026-08-21", allDay: true, location: "Room 3" });
        expect(readEvent(eventConfig(fields))).toEqual(fields);
    });

    /*
     * The grids ask this of every entry they draw, so it has to answer for a config written by
     * somebody else's client as well as by ours: `STATUS` is case-insensitive in iCalendar, and the
     * reader is where that is settled.
     */
    it("knows a cancelled event however the status was written", () => {
        expect(isCancelled(readEvent({ start: "2026-08-20T12:00:00.000Z", status: "cancelled" }))).toBe(true);
        expect(isCancelled(readEvent({ start: "2026-08-20T12:00:00.000Z", status: "CONFIRMED" }))).toBe(false);
        expect(isCancelled(readEvent({ start: "2026-08-20T12:00:00.000Z" }))).toBe(false);
        expect(isCancelled(emptyFields)).toBe(false);
    });

    it("defaults to the next full hour", () => {
        const fields = defaultFields(new Date(2026, 7, 20, 9, 41, 12));
        expect(startsAt(fields).getHours()).toBe(10);
        expect(startsAt(fields).getMinutes()).toBe(0);
        expect(endsAt(fields).getHours()).toBe(11);
    });
});

describe("all-day boundaries", () => {
    it("covers its own day and no more", () => {
        const fields = allDay("2026-08-20");
        expect(occursOn(fields, new Date(2026, 7, 19))).toBe(false);
        expect(occursOn(fields, new Date(2026, 7, 20))).toBe(true);
        expect(occursOn(fields, new Date(2026, 7, 21))).toBe(false);
    });

    it("stores the last day inclusive and still ends at the following midnight", () => {
        const fields = allDay("2026-08-20", "2026-08-22");
        expect(occursOn(fields, new Date(2026, 7, 22))).toBe(true);
        expect(occursOn(fields, new Date(2026, 7, 23))).toBe(false);
        expect(endsAt(fields).getTime()).toBe(new Date(2026, 7, 23, 0, 0, 0, 0).getTime());
    });

    it("begins at local midnight, not at midnight UTC", () => {
        expect(startsAt(allDay("2026-08-20")).getTime()).toBe(new Date(2026, 7, 20, 0, 0, 0, 0).getTime());
    });
});

describe("timed events on a day", () => {
    it("belongs to the day it starts on", () => {
        const fields = timed(new Date(2026, 7, 20, 14).toISOString(), new Date(2026, 7, 20, 15).toISOString());
        expect(occursOn(fields, new Date(2026, 7, 20))).toBe(true);
        expect(occursOn(fields, new Date(2026, 7, 21))).toBe(false);
    });

    it("spans every day it touches", () => {
        const fields = timed(new Date(2026, 7, 20, 22).toISOString(), new Date(2026, 7, 22, 2).toISOString());
        expect([19, 20, 21, 22, 23].map((day) => occursOn(fields, new Date(2026, 7, day)))).toEqual([
            false,
            true,
            true,
            true,
            false
        ]);
    });

    it("does not spill into the next day when it ends exactly at midnight", () => {
        const fields = timed(new Date(2026, 7, 20, 22).toISOString(), new Date(2026, 7, 21, 0).toISOString());
        expect(occursOn(fields, new Date(2026, 7, 21))).toBe(false);
    });

    it("places a block by the fraction of the day it covers", () => {
        const fields = timed(new Date(2026, 7, 20, 6).toISOString(), new Date(2026, 7, 20, 12).toISOString());
        const { top, height } = dayPlacement(fields, new Date(2026, 7, 20));
        expect(top).toBeCloseTo(0.25, 5);
        expect(height).toBeCloseTo(0.25, 5);
    });

    it("clamps a block that began yesterday to the top of today", () => {
        const fields = timed(new Date(2026, 7, 19, 22).toISOString(), new Date(2026, 7, 20, 3).toISOString());
        const { top, height } = dayPlacement(fields, new Date(2026, 7, 20));
        expect(top).toBe(0);
        expect(height).toBeCloseTo(0.125, 5);
    });
});

describe("side by side in a day column", () => {
    const at = (from: number, to: number) => ({ top: from / 24, height: (to - from) / 24 });

    it("leaves a block that overlaps nothing the whole width", () => {
        expect(layOutDay([at(9, 10), at(11, 12)])).toEqual([
            { left: 0, width: 1 },
            { left: 0, width: 1 }
        ]);
    });

    it("splits two overlapping blocks into halves", () => {
        expect(layOutDay([at(10, 11), at(10.5, 12)])).toEqual([
            { left: 0, width: 0.5 },
            { left: 0.5, width: 0.5 }
        ]);
    });

    it("lets a block reuse a column freed above it, and stretch over one nothing it meets is in", () => {
        // 9–12 beside 9–10 and 11–12: two columns; then 10–11 fits under 9–10 in the second.
        const [long, first, second, third] = layOutDay([at(9, 12), at(9, 10), at(11, 12), at(10, 11)]);
        expect(long).toEqual({ left: 0, width: 0.5 });
        expect(first).toEqual({ left: 0.5, width: 0.5 });
        expect(second).toEqual({ left: 0.5, width: 0.5 });
        expect(third).toEqual({ left: 0.5, width: 0.5 });
    });

    it("widens a block to the right when its neighbours there do not reach it", () => {
        // Three at once take a third each; two at nine and one alone at eleven leave the last whole.
        const [a, b, c] = layOutDay([at(9, 11), at(9, 10), at(9.5, 10.5)]);
        expect(a).toEqual({ left: 0, width: 1 / 3 });
        expect(b).toEqual({ left: 1 / 3, width: 1 / 3 });
        expect(c).toEqual({ left: 2 / 3, width: 1 / 3 });
        const [x, y, z] = layOutDay([at(9, 10), at(9, 10), at(11, 12)]);
        expect([x, y, z]).toEqual([
            { left: 0, width: 0.5 },
            { left: 0.5, width: 0.5 },
            { left: 0, width: 1 }
        ]);
    });
});

describe("the grids", () => {
    it("starts the week on the day the locale says", () => {
        const thursday = new Date(2026, 7, 20);
        expect(startOfWeek(thursday, 1).getDate()).toBe(17);
        expect(startOfWeek(thursday, 0).getDate()).toBe(16);
    });

    it("always draws six weeks, so the grid does not change height between months", () => {
        for (const month of [0, 1, 4, 11]) {
            const grid = monthGrid(new Date(2026, month, 15), 1);
            expect(grid).toHaveLength(6);
            expect(grid.every((week) => week.length === 7)).toBe(true);
        }
    });

    it("begins the month grid on the week containing the first", () => {
        const grid = monthGrid(new Date(2026, 7, 15), 1);
        expect(formatDay(grid[0][0])).toBe("2026-07-27");
        expect(grid[0].some((day) => day.getDate() === 1 && day.getMonth() === 7)).toBe(true);
    });

    it("gives the seven days of a week in order", () => {
        const days = weekDays(new Date(2026, 7, 20), 1);
        expect(days.map((day) => day.getDate())).toEqual([17, 18, 19, 20, 21, 22, 23]);
    });

    it("formats a local day rather than a UTC one", () => {
        // 23:30 local on the 20th is the 21st in UTC east of Greenwich; the grid must say the 20th.
        expect(formatDay(new Date(2026, 7, 20, 23, 30))).toBe("2026-08-20");
    });
});

describe("ordering and text", () => {
    it("puts all-day entries first, then by start", () => {
        const entries = [
            {
                title: "Later",
                fields: timed(new Date(2026, 7, 20, 15).toISOString(), new Date(2026, 7, 20, 16).toISOString())
            },
            {
                title: "Earlier",
                fields: timed(new Date(2026, 7, 20, 9).toISOString(), new Date(2026, 7, 20, 10).toISOString())
            },
            { title: "Holiday", fields: allDay("2026-08-20") }
        ];
        expect([...entries].sort(compareEvents).map((entry) => entry.title)).toEqual(["Holiday", "Earlier", "Later"]);
    });

    it("says 'all day' for a one-day event and a range for a longer one", () => {
        expect(formatWhen(allDay("2026-08-20"), "en-GB")).toContain("all day");
        expect(formatWhen(allDay("2026-08-20", "2026-08-22"), "en-GB")).toContain("–");
    });

    it("projects an event to labelled text for the agent", () => {
        const fields = {
            ...timed(new Date(2026, 7, 20, 9).toISOString(), new Date(2026, 7, 20, 10).toISOString()),
            location: "Room 3",
            notes: "Bring the plan"
        };
        const text = eventToText("Review", fields, "en-GB");
        expect(text).toContain("Review");
        expect(text).toContain("When:");
        expect(text).toContain("Where: Room 3");
        expect(text).toContain("Bring the plan");
    });

    it("reads the editor's two inputs back into one local instant", () => {
        expect(fromDayAndTime("2026-08-20", "14:30").getTime()).toBe(new Date(2026, 7, 20, 14, 30).getTime());
    });
});

describe("laying a week out as continuous bars", () => {
    /** Seven consecutive days, so the assertions can talk in column indices without a calendar. */
    const week = Array.from({ length: 7 }, (_, index) => new Date(2026, 7, 17 + index));

    const entry = (title: string, fields: EventFields) => ({ title, fields });

    it("draws a multi-day event as one segment across the columns it covers", () => {
        const segments = layOutWeek([entry("Conference", allDay("2026-08-18", "2026-08-20"))], week);
        expect(segments).toHaveLength(1);
        expect(segments[0].startIndex).toBe(1);
        expect(segments[0].endIndex).toBe(3);
        expect(segments[0].continuesBefore).toBe(false);
        expect(segments[0].continuesAfter).toBe(false);
    });

    it("cuts a run at the week boundary and marks both halves as continuing", () => {
        const long = [entry("Holiday", allDay("2026-08-14", "2026-08-25"))];
        const segment = layOutWeek(long, week)[0];
        // It covers every column of this week, and says it began before it and ends after it.
        expect(segment.startIndex).toBe(0);
        expect(segment.endIndex).toBe(6);
        expect(segment.continuesBefore).toBe(true);
        expect(segment.continuesAfter).toBe(true);
    });

    it("gives overlapping runs their own lanes and lets disjoint ones share one", () => {
        const segments = layOutWeek(
            [
                entry("Long", allDay("2026-08-17", "2026-08-20")),
                entry("Overlaps", allDay("2026-08-19", "2026-08-21")),
                entry("After", allDay("2026-08-22", "2026-08-23"))
            ],
            week
        );
        const lane = (title: string) => segments.find((segment) => segment.entry.title === title)?.lane;
        expect(lane("Long")).toBe(0);
        expect(lane("Overlaps")).toBe(1);
        // "After" starts the day "Long" is over, so it costs no second lane.
        expect(lane("After")).toBe(0);
    });

    it("keeps a lane reserved across every column of a run, so nothing is drawn through it", () => {
        const segments = layOutWeek(
            [entry("Across", allDay("2026-08-17", "2026-08-23")), entry("Wednesday", allDay("2026-08-19"))],
            week
        );
        expect(segments.find((segment) => segment.entry.title === "Across")?.lane).toBe(0);
        expect(segments.find((segment) => segment.entry.title === "Wednesday")?.lane).toBe(1);
    });

    it("ignores entries that fall outside the week entirely", () => {
        expect(layOutWeek([entry("Elsewhere", allDay("2026-09-14"))], week)).toEqual([]);
    });
});

describe("the ranges a drag means", () => {
    it("snaps down to the quarter hour", () => {
        expect(formatTime(snapTime(new Date(2026, 7, 20, 10, 7), 15))).toBe("10:00");
        expect(formatTime(snapTime(new Date(2026, 7, 20, 10, 52), 15))).toBe("10:45");
    });

    it("sorts the two ends, so dragging upwards means the same as dragging down", () => {
        const down = timedRange(new Date(2026, 7, 20, 9), new Date(2026, 7, 20, 11));
        const up = timedRange(new Date(2026, 7, 20, 11), new Date(2026, 7, 20, 9));
        expect(up).toEqual(down);
    });

    it("gives a drag that never moved a length rather than no duration", () => {
        const at = new Date(2026, 7, 20, 9);
        const range = timedRange(at, at, 30);
        expect(new Date(range.end).getTime() - new Date(range.start).getTime()).toBe(30 * 60 * 1000);
    });

    it("stores a day drag inclusively at both ends, in either direction", () => {
        const range = allDayRange(new Date(2026, 7, 22), new Date(2026, 7, 20));
        expect(range).toMatchObject({ allDay: true, start: "2026-08-20", end: "2026-08-22" });
    });
});

describe("moving an event to today", () => {
    it("keeps the time of day and the length", () => {
        const fields = timed(new Date(2026, 7, 20, 14, 30).toISOString(), new Date(2026, 7, 20, 16).toISOString());
        const moved = movedToToday(fields, new Date(2026, 8, 3, 11));
        expect(startsAt(moved).getTime()).toBe(new Date(2026, 8, 3, 14, 30).getTime());
        expect(endsAt(moved).getTime() - startsAt(moved).getTime()).toBe(90 * 60 * 1000);
    });

    it("keeps a multi-day all-day event as long as it was", () => {
        const moved = movedToToday(allDay("2026-08-20", "2026-08-22"), new Date(2026, 8, 3));
        expect(moved.start).toBe("2026-09-03");
        expect(moved.end).toBe("2026-09-05");
    });
});
