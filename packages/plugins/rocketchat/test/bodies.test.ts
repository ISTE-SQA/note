import {
    SETTLE_MS,
    recordBodies,
    settledBodies,
    unsettled,
    wantedBodies,
    type BodyEntry,
    type BodyRow
} from "../src/lib/bodies.js";
import { describe, expect, it } from "vitest";

/**
 * The transcript's text cache (`lib/bodies.ts`): what it asks for again, and what it refuses to believe.
 *
 * Each case is a way the old cache — every id read once, a failure recorded as empty — left the wrong
 * words on screen until the room was left.
 */

const NOW = Date.parse("2026-09-13T12:00:00Z");
const LONG_AGO = "2026-01-01T00:00:00Z";

function row(id: string, editedAt = "", createdAt = LONG_AGO): BodyRow {
    return { id, editedAt, createdAt };
}

function texts(cache: ReadonlyMap<string, BodyEntry>): Record<string, string> {
    return Object.fromEntries([...cache].map(([id, entry]) => [id, entry.text]));
}

describe("the text of a message", () => {
    it("is asked for once and then kept", () => {
        const asked = wantedBodies([row("a")], new Map(), NOW);
        const cache = recordBodies(asked, new Map(), new Map([["a", "hello"]]), NOW);
        expect(texts(cache)).toEqual({ a: "hello" });
        expect(wantedBodies([row("a")], cache, NOW + 1000)).toEqual([]);
    });

    it("is never asked for when the mirror said there is none", () => {
        // A picture posted on its own: no document, so asking would take the batch to the network.
        const picture: BodyRow = { ...row("p"), hasText: false };
        expect(wantedBodies([row("a"), picture], new Map(), NOW)).toEqual([row("a")]);
        expect(unsettled([picture], new Map(), NOW)).toBe(false);
    });

    it("is asked for again when the message has been edited", () => {
        const cache = recordBodies([row("a")], new Map(), new Map([["a", "old"]]), NOW);
        const edited = row("a", "2026-09-13T12:01:00Z");
        expect(wantedBodies([edited], cache, NOW + 60_000)).toEqual([edited]);
        const after = recordBodies([edited], cache, new Map([["a", "new"]]), NOW + 60_000);
        expect(texts(after)).toEqual({ a: "new" });
        expect(wantedBodies([edited], after, NOW + 61_000)).toEqual([]);
    });

    it("does not believe the pre-edit words read back before the rewrite landed", () => {
        const cache = recordBodies([row("a")], new Map(), new Map([["a", "old"]]), NOW);
        const edited = row("a", "2026-09-13T12:01:00Z");
        const early = recordBodies([edited], cache, new Map([["a", "old"]]), NOW + 60_000);
        expect(wantedBodies([edited], early, NOW + 62_000)).toEqual([edited]);
        expect(unsettled([edited], early, NOW + 62_000)).toBe(true);
        // …and stops asking once the window has passed, so a no-op edit is not a request forever.
        expect(wantedBodies([edited], early, NOW + 60_000 + SETTLE_MS)).toEqual([]);
    });

    it("does not believe an empty body read in the moment between create and write", () => {
        const fresh = row("a", "", new Date(NOW - 200).toISOString());
        const early = recordBodies([fresh], new Map(), new Map([["a", ""]]), NOW);
        expect(wantedBodies([fresh], early, NOW + 2000)).toEqual([fresh]);
        const later = recordBodies([fresh], early, new Map([["a", "there it is"]]), NOW + 2000);
        expect(texts(later)).toEqual({ a: "there it is" });
        expect(wantedBodies([fresh], later, NOW + 3000)).toEqual([]);
    });

    it("believes an empty body on a message that is not new", () => {
        const cache = recordBodies([row("a")], new Map(), new Map([["a", ""]]), NOW);
        expect(wantedBodies([row("a")], cache, NOW + 1000)).toEqual([]);
    });

    it("records nothing when the read fails, so it is asked for again", () => {
        const cache = recordBodies([row("a"), row("b")], new Map(), undefined, NOW);
        expect(cache.size).toBe(0);
        expect(wantedBodies([row("a"), row("b")], cache, NOW + 1000)).toHaveLength(2);
    });

    it("retries an id the answer left out, within the window and not beyond it", () => {
        const cache = recordBodies([row("a")], new Map(), new Map(), NOW);
        expect(wantedBodies([row("a")], cache, NOW + 2000)).toHaveLength(1);
        expect(wantedBodies([row("a")], cache, NOW + SETTLE_MS)).toEqual([]);
    });
});

describe("a text the platform says has changed (ADR 0135)", () => {
    it("is believed at once, even for a message made a moment ago", () => {
        const fresh: BodyRow = { id: "m", editedAt: "", createdAt: new Date(NOW - 1000).toISOString() };
        // Read before the mirror's write landed: empty, and still awaited.
        const early = recordBodies([fresh], new Map(), new Map([["m", ""]]), NOW);
        expect(unsettled([fresh], early, NOW)).toBe(true);

        const settled = settledBodies([fresh], early, new Map([["m", "the words"]]), NOW + 500);
        expect(settled.get("m")?.text).toBe("the words");
        expect(wantedBodies([fresh], settled, NOW + 600)).toEqual([]);
    });

    it("keeps what it had for an id the answer left out", () => {
        const known: BodyRow = { id: "m", editedAt: "", createdAt: LONG_AGO };
        const cache = recordBodies([known], new Map(), new Map([["m", "before"]]), NOW);
        expect(settledBodies([known], cache, new Map(), NOW).get("m")?.text).toBe("before");
    });
});
