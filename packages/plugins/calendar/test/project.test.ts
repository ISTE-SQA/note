import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { eventProjection, type EventClient } from "../service/project.js";

/**
 * An event's text projection reads its notes only from a document filed under the event, and only
 * inside a walk the platform began (14 December review, M1 and M2): `notesId` is a string anybody who
 * can edit the event can set, and the read is composed at whatever authority the walk was begun at.
 */

function container(id: string, type: string, parentId: string | null, config: Record<string, unknown> = {}): Container {
    return { id, title: id, parentId, type, config } as unknown as Container;
}

const fields = { start: "2026-09-20T09:00:00.000Z", end: "2026-09-20T10:00:00.000Z", allDay: false };

/** A client over a fixed tree, recording which containers' text it was asked for. */
function clientOver(event: Container, children: Container[]): { client: EventClient; read: string[] } {
    const read: string[] = [];
    const client = {
        getContainer: async () => event,
        iterateChildren: async function* () {
            yield* children;
        },
        getContainerText: async (id: string) => {
            read.push(id);
            return { text: `text of ${id}`, source: "document", truncated: false };
        }
    } as unknown as EventClient;
    return { client, read };
}

describe("an event's text projection", () => {
    it("includes the notes filed under the event", async () => {
        const event = container("event-1", "calendar-event", "calendar-1", { ...fields, notesId: "notes-1" });
        const { client, read } = clientOver(event, [container("notes-1", "document", "event-1")]);

        const text = await eventProjection(client, "event-1", "pt_ticket", "en-GB");

        expect(text).toContain("text of notes-1");
        expect(read).toEqual(["notes-1"]);
    });

    it("reads nothing through a notesId that names a container outside the event", async () => {
        const event = container("event-1", "calendar-event", "calendar-1", { ...fields, notesId: "someone-elses" });
        const { client, read } = clientOver(event, [container("notes-1", "document", "event-1")]);

        const text = await eventProjection(client, "event-1", "pt_ticket", "en-GB");

        expect(text).not.toContain("someone-elses");
        expect(read).toEqual([]);
    });

    it("composes nothing when the platform handed it no ticket", async () => {
        const event = container("event-1", "calendar-event", "calendar-1", { ...fields, notesId: "notes-1" });
        const { client, read } = clientOver(event, [container("notes-1", "document", "event-1")]);

        await eventProjection(client, "event-1", undefined, "en-GB");

        expect(read).toEqual([]);
    });
});
