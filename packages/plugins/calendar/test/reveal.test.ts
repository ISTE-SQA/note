import { entryOf } from "../src/lib/reveal.js";
import { eventType } from "../src/lib/events.js";
import type { ContainerSearchHit } from "@note/plugin-api";
import { describe, expect, it } from "vitest";

/**
 * Which entry a search result is about (ADR 0059).
 *
 * The interesting case is the one that is not the hit itself: an appointment's notes are a **document
 * under it** (ADR 0021), so a search for something written in the notes finds the document — and the
 * place to go is the appointment, on the day it is on.
 */

function hit(partial: Partial<ContainerSearchHit> & { containerId: string; type: string }): ContainerSearchHit {
    return { id: partial.containerId, title: "", ...partial };
}

describe("the entry a calendar hit is about", () => {
    it("is the appointment itself", () => {
        expect(entryOf(hit({ containerId: "e1", type: eventType }), eventType)).toBe("e1");
    });

    it("is the appointment above a document, when the notes matched", () => {
        const found = hit({
            containerId: "doc1",
            type: "document",
            path: [
                { id: "cal", title: "Work", type: "calendar" },
                { id: "2026-08", title: "August", type: "calendar-period" },
                { id: "e1", title: "Retro", type: eventType }
            ]
        });

        expect(entryOf(found, eventType)).toBe("e1");
    });

    it("is the innermost one, where events somehow nest", () => {
        const found = hit({
            containerId: "doc1",
            type: "document",
            path: [
                { id: "outer", title: "Trip", type: eventType },
                { id: "inner", title: "Dinner", type: eventType }
            ]
        });

        expect(entryOf(found, eventType)).toBe("inner");
    });

    it("is nothing for a hit that is not in an entry", () => {
        // A month folder, or the calendar container itself. There is no day to go to, so the shell
        // opens it the way it always did.
        const found = hit({
            containerId: "2026-08",
            type: "calendar-period",
            path: [{ id: "cal", title: "Work", type: "calendar" }]
        });

        expect(entryOf(found, eventType)).toBeUndefined();
    });
});
