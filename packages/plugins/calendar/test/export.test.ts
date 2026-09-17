import { eventAsIcs, notesUnder, type ExportReader } from "../src/lib/export.js";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * The service's export reads with the calendar's type-wide authority, so the notes it prints must be
 * the event's own. An id in the config that names a document anywhere else is read as "no notes".
 */

function container(id: string, type: string, parentId: string | null, config: Record<string, unknown> = {}): Container {
    return { id, title: id, parentId, type, config } as unknown as Container;
}

const event = container("event-1", "calendar-event", "calendar-1", {
    start: "2026-09-20T09:00:00.000Z",
    end: "2026-09-20T10:00:00.000Z",
    allDay: false
});

function serviceReader(tree: Record<string, Container[]>, texts: Record<string, string>): ExportReader {
    const children: ExportReader["children"] = async (id) => tree[id] ?? [];
    return { children, notes: notesUnder(children, async (id) => texts[id] ?? "") };
}

const user = { displayName: "Ada", email: "ada@example.test" };

describe("the service's iCalendar export", () => {
    it("writes the notes filed under the event", async () => {
        const withNotes = { ...event, config: { ...event.config, notesId: "notes-1" } } as Container;
        const read = serviceReader(
            { "event-1": [container("notes-1", "document", "event-1")] },
            { "notes-1": "Agenda" }
        );
        const ics = await eventAsIcs(withNotes, read, user);
        expect(ics).toContain("DESCRIPTION:Agenda");
    });

    it("reads nothing through a notesId that names a container outside the event", async () => {
        const stolen = { ...event, config: { ...event.config, notesId: "someone-elses" } } as Container;
        const read = serviceReader(
            { "event-1": [container("notes-1", "document", "event-1")] },
            { "someone-elses": "Their private document" }
        );
        const ics = await eventAsIcs(stolen, read, user);
        expect(ics).not.toContain("Their private document");
        expect(ics).not.toContain("DESCRIPTION");
    });

    it("confines an exception's notes to the exception", async () => {
        const series = {
            ...event,
            config: { ...event.config, recurrence: "FREQ=WEEKLY" }
        } as Container;
        const exception = container("exception-1", "calendar-event", "event-1", {
            ...event.config,
            recurrenceId: "2026-09-27T09:00:00.000Z",
            notesId: "someone-elses"
        });
        const read = serviceReader({ "event-1": [exception] }, { "someone-elses": "Their private document" });
        const ics = await eventAsIcs(series, read, user);
        expect(ics).not.toContain("Their private document");
    });
});
