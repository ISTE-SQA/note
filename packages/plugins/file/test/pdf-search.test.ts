import { findMatches, joinTextItems, matchItemRanges } from "../src/lib/pdf-search";
import { describe, expect, it } from "vitest";

/**
 * The matcher behind find-in-document. It is worth its own suite because two callers depend on it
 * agreeing with itself: the counter walks text extracted from the whole document, and the painter
 * walks the text layer of one rendered page. If a character offset meant different things in those
 * two places, "3 of 12" would box the wrong words — and that is exactly the kind of bug that looks
 * like a rendering problem.
 */

describe("joining a page's text items", () => {
    it("records where each item starts, with a sentinel at the end", () => {
        const { text, starts } = joinTextItems(["Attention", " Is All", " You Need"]);
        expect(text).toBe("Attention Is All You Need");
        expect(starts).toEqual([0, 9, 16, 25]);
    });

    it("is empty for a page with no text on it", () => {
        expect(joinTextItems([])).toEqual({ text: "", starts: [0] });
    });
});

describe("finding matches", () => {
    it("finds every occurrence, case-insensitively", () => {
        expect(findMatches("The transformer, the Transformer", "transformer")).toEqual([
            { start: 4, end: 15 },
            { start: 21, end: 32 }
        ]);
    });

    it("does not overlap: aaaa holds two aa, not three", () => {
        expect(findMatches("aaaa", "aa")).toEqual([
            { start: 0, end: 2 },
            { start: 2, end: 4 }
        ]);
    });

    it("finds nothing for an empty or blank query", () => {
        expect(findMatches("anything", "")).toEqual([]);
        expect(findMatches("anything", "   ")).toEqual([]);
    });

    it("ignores the whitespace around what was typed", () => {
        expect(findMatches("attention is all", "  attention ")).toEqual([{ start: 0, end: 9 }]);
    });
});

describe("splitting a match across text items", () => {
    // The case that matters: PDFs break words across items constantly — kerning pairs, a change of
    // font, a ligature — so most matches are several boxes rather than one.
    const { starts } = joinTextItems(["Atten", "tion Is", " All"]);

    it("covers each item the match runs through, in that item's own offsets", () => {
        expect(matchItemRanges({ start: 0, end: 9 }, starts)).toEqual([
            { itemIndex: 0, from: 0, to: 5 },
            { itemIndex: 1, from: 0, to: 4 }
        ]);
    });

    it("stays inside one item when the match does", () => {
        expect(matchItemRanges({ start: 5, end: 9 }, starts)).toEqual([{ itemIndex: 1, from: 0, to: 4 }]);
    });

    it("names no item it does not touch", () => {
        expect(matchItemRanges({ start: 12, end: 16 }, starts)).toEqual([{ itemIndex: 2, from: 0, to: 4 }]);
    });
});
