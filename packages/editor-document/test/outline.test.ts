import { activeEntry, ancestorsOf, outlineEntries, visibleEntries } from "../src/outline/outline.js";
import { documentSections } from "@note/editor-model";
import { describe, expect, it } from "vitest";

const source = ["# Report", "", "## One", "### One.a", "### One.b", "## Two", "### Two.a", "## One"].join("\n");

describe("outlineEntries", () => {
    const entries = outlineEntries(documentSections(source));

    it("leaves out a lone title, as the sections do", () => {
        expect(entries.map((entry) => entry.section.title)).toEqual(["One", "One.a", "One.b", "Two", "Two.a", "One"]);
        expect(entries.map((entry) => entry.depth)).toEqual([0, 1, 1, 0, 1, 0]);
    });

    it("keys repeated titles apart", () => {
        expect(new Set(entries.map((entry) => entry.key)).size).toBe(entries.length);
    });

    it("finds the way down to an entry", () => {
        expect(ancestorsOf(entries, 4)).toEqual([3]);
        expect(ancestorsOf(entries, 0)).toEqual([]);
    });

    it("shows children only under expanded entries", () => {
        expect(visibleEntries(entries, () => false)).toEqual([0, 3, 5]);
        expect(visibleEntries(entries, (index) => index === 3)).toEqual([0, 3, 4, 5]);
    });
});

describe("activeEntry", () => {
    it("is the last heading at or above the reading line", () => {
        expect(activeEntry([10, 200, 400], 250)).toBe(1);
        expect(activeEntry([10, 200, 400], 5)).toBeUndefined();
    });

    it("skips a heading it cannot place", () => {
        expect(activeEntry([10, undefined, 30], 100)).toBe(2);
    });
});
