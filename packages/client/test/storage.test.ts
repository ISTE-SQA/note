import { describe, expect, it } from "vitest";
import { barSegments, localSegments, paletteSlots, restKey, serverSegments, slotsFor } from "@/lib/storage";

/**
 * The rules Settings → Storage is drawn by (ADR 0163). The component only renders what these say.
 */
const label = (type: string) => type.toUpperCase();

describe("slotsFor", () => {
    it("gives the first eight types a colour each and no more", () => {
        const types = Array.from({ length: 11 }, (_, index) => `t${index}`);
        const slots = slotsFor(types);
        expect(slots.size).toBe(paletteSlots);
        expect(slots.get("t0")).toBe(0);
        expect(slots.get("t7")).toBe(7);
        expect(slots.has("t8")).toBe(false);
    });
});

describe("barSegments", () => {
    /**
     * Colour follows the type, never the rank: the local chart is drawn with the server's slots, so a
     * type that is third here and first there is the same colour in both.
     */
    it("orders by the shared slot rather than by this chart's own sizes, and folds the rest", () => {
        const slots = slotsFor(["document", "file"]);
        const bar = barSegments(
            [
                { key: "type:file", type: "file", label: "File", documentBytes: 0, fileBytes: 900 },
                { key: "type:document", type: "document", label: "Document", documentBytes: 10, fileBytes: 0 },
                { key: "type:mail", type: "mail", label: "Mail", documentBytes: 30, fileBytes: 0 },
                { key: "code", label: "Plugin code", documentBytes: 20, fileBytes: 0 }
            ],
            slots
        );
        expect(bar.map((segment) => [segment.key, segment.slot])).toEqual([
            ["type:document", 0],
            ["type:file", 1],
            [restKey, undefined]
        ]);
        expect(bar[2]).toEqual(expect.objectContaining({ documentBytes: 50, fileBytes: 0 }));
    });

    it("draws no mark for something that holds nothing", () => {
        const bar = barSegments(
            [{ key: "type:document", type: "document", label: "Document", documentBytes: 0, fileBytes: 0 }],
            slotsFor(["document"])
        );
        expect(bar).toEqual([]);
    });
});

describe("segments from the two answers", () => {
    it("adds the trash to the server's types, because it is still stored", () => {
        const segments = serverSegments(
            {
                types: [{ type: "document", containers: 2, documentBytes: 100, fileBytes: 5 }],
                trash: { containers: 1, documentBytes: 7, fileBytes: 0 },
                files: { count: 1, bytes: 5 },
                measuredAt: "2026-09-15T00:00:00.000Z"
            },
            label
        );
        expect(segments.map((segment) => [segment.key, segment.label])).toEqual([
            ["type:document", "DOCUMENT"],
            ["trash", "In the trash"]
        ]);
    });

    it("keeps what is not a type on the local side, so the parts add up to the copy", () => {
        const segments = localSegments(
            {
                types: [{ type: "file", containers: 1, documentBytes: 1, fileBytes: 100 }],
                unplaced: { containers: 1, documentBytes: 3, fileBytes: 0 },
                code: { rows: 4, bytes: 40 },
                other: { rows: 2, bytes: 0 },
                measuredAt: "2026-09-15T00:00:00.000Z"
            },
            label
        );
        expect(segments.map((segment) => segment.key)).toEqual(["type:file", "unplaced", "code"]);
    });
});
