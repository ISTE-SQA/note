import {
    compareEvents,
    dayPlacement,
    defaultFields,
    emptyFields,
    endsAt,
    eventConfig,
    eventToText,
    formatDay,
    formatWhen,
    fromDayAndTime,
    monthGrid,
    occursOn,
    readEvent,
    startOfWeek,
    startsAt,
    weekDays,
    type EventFields
} from "../src/model.js";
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
