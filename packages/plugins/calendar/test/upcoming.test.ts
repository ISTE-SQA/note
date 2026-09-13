import { eventConfig, emptyFields, type EventFields } from "../src/lib/model.js";
import { leadTimes, reminderKey, remindersBetween, type UpcomingSource } from "../src/lib/upcoming.js";
import { describe, expect, it } from "vitest";

/**
 * "Before an event" (ADR 0153): which reminders a pass over `(from, to]` reports. Every case is a
 * moment either inside or just outside the window, because the bug this file exists to prevent is a
 * reminder sent twice or never.
 */

const owner = "00000000-0000-7000-8000-000000000001";

function source(id: string, fields: Partial<EventFields>, parentId: string | null = "calendar"): UpcomingSource {
    return { id, title: `Event ${id}`, ownerId: owner, parentId, config: eventConfig({ ...emptyFields, ...fields }) };
}

const minute = 60_000;
const at = (iso: string): Date => new Date(iso);

describe("remindersBetween", () => {
    const meeting = source("meeting", {
        start: "2026-09-20T10:00:00.000Z",
        end: "2026-09-20T11:00:00.000Z",
        priority: "high"
    });

    it("reports a day-before reminder in the minute it falls due, and only then", () => {
        const dayBefore = at("2026-09-19T10:00:00.000Z");
        const due = remindersBetween([meeting], new Date(dayBefore.getTime() - minute), dayBefore);
        expect(due.map((reminder) => reminder.lead.id)).toEqual(["1d"]);
        expect(due[0]!.fields.priority).toBe("high");
        expect(due[0]!.ownerId).toBe(owner);

        // The next pass starts where that one ended, and must not see it again.
        expect(remindersBetween([meeting], dayBefore, new Date(dayBefore.getTime() + minute))).toEqual([]);
    });

    it("reports every lead time exactly once across consecutive passes", () => {
        const seen: string[] = [];
        let from = at("2026-09-12T09:00:00.000Z");
        const end = at("2026-09-20T10:01:00.000Z");
        while (from < end) {
            const to = new Date(from.getTime() + 7 * minute);
            seen.push(...remindersBetween([meeting], from, to).map((reminder) => reminder.lead.id));
            from = to;
        }
        expect(seen.sort()).toEqual(leadTimes.map((lead) => lead.id).sort());
    });

    it("skips cancelled and declined events", () => {
        const cancelled = source("cancelled", { ...meeting, start: "2026-09-20T10:00:00.000Z", status: "CANCELLED" });
        const declined = source("declined", { start: "2026-09-20T10:00:00.000Z", myPartstat: "DECLINED" });
        const window = [at("2026-09-20T09:59:00.000Z"), at("2026-09-20T10:00:00.000Z")] as const;
        expect(remindersBetween([cancelled, declined], ...window)).toEqual([]);
    });

    it("reminds about each occurrence of a series, not an occurrence an exception replaces", () => {
        const weekly = source("weekly", {
            start: "2026-09-03T08:00:00.000Z",
            end: "2026-09-03T08:30:00.000Z",
            recurrence: "FREQ=WEEKLY"
        });
        // The 17th was moved to the 18th.
        const moved = source(
            "moved",
            {
                start: "2026-09-18T08:00:00.000Z",
                end: "2026-09-18T08:30:00.000Z",
                recurrenceId: "2026-09-17T08:00:00.000Z",
                uid: "weekly"
            },
            "weekly"
        );
        const startsIn = (from: string, to: string): string[] =>
            remindersBetween([weekly, moved], at(from), at(to))
                .filter((reminder) => reminder.lead.id === "0m")
                .map((reminder) => `${reminder.eventId}@${reminder.fields.start}`);

        expect(startsIn("2026-09-10T07:59:00.000Z", "2026-09-10T08:00:00.000Z")).toEqual([
            "weekly@2026-09-10T08:00:00.000Z"
        ]);
        expect(startsIn("2026-09-17T07:59:00.000Z", "2026-09-17T08:00:00.000Z")).toEqual([]);
        expect(startsIn("2026-09-18T07:59:00.000Z", "2026-09-18T08:00:00.000Z")).toEqual([
            "moved@2026-09-18T08:00:00.000Z"
        ]);
    });

    it("names one reminder the same way however many passes see it", () => {
        const window = [at("2026-09-20T08:59:00.000Z"), at("2026-09-20T09:00:00.000Z")] as const;
        const [first] = remindersBetween([meeting], ...window);
        const [again] = remindersBetween([meeting], ...window);
        expect(reminderKey(first!)).toBe(reminderKey(again!));
        expect(reminderKey(first!)).toContain(":1h");
    });
});
