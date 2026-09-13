import type { Container } from "@note/protocol";
import { describeImport, planImport, type ExistingEvent } from "../src/lib/import.js";
import { parseIcs, priorityFromIcs, writeIcs } from "../src/lib/ics.js";
import { emptyFields, eventConfig, readEvent, type EventFields } from "../src/lib/model.js";
import { describe, expect, it } from "vitest";

/**
 * Importing an `.ics` file (ADR 0153). The property that matters most is that an import is
 * repeatable: the same file twice changes nothing, and a newer copy updates what the first one made.
 */

const file = (...events: string[][]): string =>
    ["BEGIN:VCALENDAR", "VERSION:2.0", ...events.flat(), "END:VCALENDAR"].join("\r\n");

const vevent = (lines: string[]): string[] => ["BEGIN:VEVENT", ...lines, "END:VEVENT"];

const lecture = vevent([
    "UID:lecture-1@uni.example",
    "SUMMARY:Software Engineering",
    "DTSTART:20261012T080000Z",
    "DTEND:20261012T093000Z",
    "RRULE:FREQ=WEEKLY;COUNT=14",
    "PRIORITY:1",
    "LOCATION:V47.01"
]);

const exam = vevent(["UID:exam@uni.example", "SUMMARY:Exam", "DTSTART;VALUE=DATE:20270210", "SEQUENCE:2"]);

function existing(id: string, title: string, fields: Partial<EventFields>, parentId = "calendar"): ExistingEvent {
    const config = eventConfig({ ...emptyFields, ...fields });
    return {
        container: { id, title, parentId, type: "calendar-event", config } as unknown as Container,
        fields: readEvent(config)
    };
}

describe("priority in iCalendar", () => {
    it("reads RFC 5545's three bands", () => {
        expect(["0", "1", "4", "5", "6", "9", "x", ""].map(priorityFromIcs)).toEqual([
            "",
            "high",
            "high",
            "medium",
            "low",
            "low",
            "",
            ""
        ]);
    });

    it("survives a round trip through writeIcs", () => {
        const fields: EventFields = {
            ...emptyFields,
            start: "2026-09-20T10:00:00.000Z",
            end: "2026-09-20T11:00:00.000Z",
            priority: "medium"
        };
        const text = writeIcs({ uid: "x", title: "Review", fields, method: "PUBLISH", now: new Date() });
        expect(text).toContain("PRIORITY:5");
        expect(parseIcs(text)[0]!.fields.priority).toBe("medium");
    });
});

describe("planImport", () => {
    it("creates everything in a file the calendar has never seen", () => {
        const plan = planImport(parseIcs(file(lecture, exam)), []);
        expect(plan.steps.map((step) => [step.kind, step.title])).toEqual([
            ["create", "Software Engineering"],
            ["create", "Exam"]
        ]);
        const created = plan.steps[0]!;
        expect(created.fields.priority).toBe("high");
        expect(created.fields.recurrence).toBe("FREQ=WEEKLY;COUNT=14");
        expect(created.fields.uid).toBe("lecture-1@uni.example");
    });

    it("changes nothing when the same file is imported again", () => {
        const first = planImport(parseIcs(file(lecture, exam)), []);
        const imported = first.steps.map((step, index) => existing(`id-${index}`, step.title, step.fields));
        const again = planImport(parseIcs(file(lecture, exam)), imported);
        expect(again.steps).toEqual([]);
        expect(again.unchanged).toBe(2);
        expect(describeImport({ created: 0, updated: 0, unchanged: 2, skipped: 0, failed: 0 })).toBe(
            "2 already up to date."
        );
    });

    it("updates the appointment and keeps what was added here", () => {
        const current = existing("lecture", "Software Engineering", {
            start: "2026-10-12T08:00:00.000Z",
            end: "2026-10-12T09:30:00.000Z",
            uid: "lecture-1@uni.example",
            notesId: "notes-page",
            invitees: [{ channel: "mail", address: "anna@example.org", name: "Anna", providerId: "" }]
        });
        const moved = vevent([
            "UID:lecture-1@uni.example",
            "SUMMARY:Software Engineering",
            "DTSTART:20261012T090000Z",
            "DTEND:20261012T103000Z",
            "LOCATION:V47.02"
        ]);
        const [step] = planImport(parseIcs(file(moved)), [current]).steps;
        expect(step?.kind).toBe("update");
        expect(step!.fields.start).toBe("2026-10-12T09:00:00.000Z");
        expect(step!.fields.location).toBe("V47.02");
        expect(step!.fields.notesId).toBe("notes-page");
        expect(step!.fields.invitees).toHaveLength(1);
    });

    it("keeps a priority set here when the file says none, and takes one the file does say", () => {
        const mine = existing("exam", "Exam", {
            start: "2027-02-10",
            end: "2027-02-10",
            allDay: true,
            uid: "exam@uni.example",
            priority: "high"
        });
        const renamed = vevent(["UID:exam@uni.example", "SUMMARY:Final exam", "DTSTART;VALUE=DATE:20270210"]);
        expect(planImport(parseIcs(file(renamed)), [mine]).steps[0]!.fields.priority).toBe("high");

        const lowered = vevent(["UID:exam@uni.example", "SUMMARY:Exam", "DTSTART;VALUE=DATE:20270210", "PRIORITY:9"]);
        expect(planImport(parseIcs(file(lowered)), [mine]).steps[0]!.fields.priority).toBe("low");
    });

    it("ignores an older revision of an event it already holds", () => {
        const newer = existing("exam", "Exam", {
            start: "2027-02-11",
            end: "2027-02-11",
            allDay: true,
            uid: "exam@uni.example",
            sequence: 3
        });
        const plan = planImport(parseIcs(file(exam)), [newer]);
        expect(plan.steps).toEqual([]);
        expect(plan.unchanged).toBe(1);
    });

    it("matches an event this instance exported, whose UID is its container id", () => {
        const ours = existing("0192f1a0-0000-7000-8000-00000000abcd", "Standup", {
            start: "2026-09-20T10:00:00.000Z",
            end: "2026-09-20T10:15:00.000Z"
        });
        const text = writeIcs({
            uid: ours.container.id,
            title: "Standup",
            fields: { ...ours.fields, location: "Room 2" },
            method: "PUBLISH",
            now: new Date()
        });
        const [step] = planImport(parseIcs(text), [ours]).steps;
        expect(step?.kind).toBe("update");
    });

    it("files an exception under its series, after the series", () => {
        const moved = vevent([
            "UID:lecture-1@uni.example",
            "RECURRENCE-ID:20261019T080000Z",
            "SUMMARY:Software Engineering (moved)",
            "DTSTART:20261020T080000Z",
            "DTEND:20261020T093000Z"
        ]);
        const plan = planImport(parseIcs(file(moved, lecture)), []);
        expect(plan.steps.map((step) => step.kind === "create" && (step.seriesUid ?? "series"))).toEqual([
            "series",
            "lecture-1@uni.example"
        ]);
    });

    it("skips an answer to an invitation", () => {
        const reply = ["METHOD:REPLY", ...vevent(["UID:1", "SUMMARY:Re", "DTSTART:20260920T100000Z"])];
        const plan = planImport(parseIcs(file(reply)), []);
        expect(plan.steps).toEqual([]);
        expect(plan.skipped).toBe(1);
    });
});
