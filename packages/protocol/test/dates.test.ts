import { describe, expect, it } from "vitest";
import { shownCreatedAt, shownUpdatedAt } from "../src/containers.js";

/**
 * Which of a container's four dates a person is shown (ADR 0182).
 *
 * The rule itself is three `??`s, and it is tested because it is written out **four times** — here,
 * over a database row in the server, as SQL in two listing sorts, and as a resolver over whatever
 * shape an answer had in the desktop copy's projection. A divergence between them is a search whose
 * results disagree with the date printed beside them, and neither half looks wrong on its own.
 */

const ours = { createdAt: "2026-09-16T12:00:00.000Z", updatedAt: "2026-09-16T12:00:00.000Z" };

describe("the dates a reader is shown", () => {
    it("uses this instance's own for something that is from here", () => {
        expect(shownCreatedAt(ours)).toBe(ours.createdAt);
        expect(shownUpdatedAt(ours)).toBe(ours.updatedAt);
    });

    it("prefers the source's, for something that is from somewhere else", () => {
        const page = { ...ours, sourceCreatedAt: "2019-03-04T11:00:00.000Z", sourceUpdatedAt: "2026-03-01T08:00:00Z" };
        expect(shownCreatedAt(page)).toBe("2019-03-04T11:00:00.000Z");
        expect(shownUpdatedAt(page)).toBe("2026-03-01T08:00:00Z");
    });

    /**
     * The fallback that earns the function. A mail has a sent date and no edit date, because nobody
     * edits one after it leaves — so its last change is when it was sent, and not the afternoon a
     * mirror wrote the row. Falling straight through to `updatedAt` would put every message of a
     * nine-year import at the top of "most recently changed".
     */
    it("reads a thing that was never edited as last changed when it was made", () => {
        const mail = { ...ours, sourceCreatedAt: "2019-03-04T11:00:00.000Z", sourceUpdatedAt: null };
        expect(shownUpdatedAt(mail)).toBe("2019-03-04T11:00:00.000Z");
        expect(shownCreatedAt(mail)).toBe("2019-03-04T11:00:00.000Z");
    });

    /**
     * And a container whose mirror has learnt only half of it — a wiki page listed but never read,
     * which knows its latest revision and not when it was created (ADR 0182).
     */
    it("takes each date on its own where the source knows only one of them", () => {
        const listed = { ...ours, sourceCreatedAt: null, sourceUpdatedAt: "2026-03-01T08:00:00Z" };
        expect(shownUpdatedAt(listed)).toBe("2026-03-01T08:00:00Z");
        expect(shownCreatedAt(listed)).toBe(ours.createdAt);
    });
});
