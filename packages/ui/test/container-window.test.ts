import { visibleRange } from "../src/components/container-list/window.js";
import { describe, expect, it } from "vitest";

/**
 * The windowed listing's arithmetic (`container-list/window.ts`).
 *
 * Worth its own file for one reason: the rows do not start at the top of the scroller, and every bug
 * this has had was that fact being forgotten. A listing can now carry a `lead` — a wiki category's
 * description, which is a paragraph or several — and a window computed without subtracting it draws
 * rows from further down the list than the ones on screen, silently and only after scrolling.
 */

const rows = { viewportHeight: 400, rowHeight: 40, count: 1000, overscan: 5 };

describe("which rows a windowed listing draws", () => {
    it("starts at the top when nothing is scrolled", () => {
        expect(visibleRange({ ...rows, scrollTop: 0, listTop: 0 })).toEqual({ first: 0, last: 20 });
    });

    it("moves the window by a row per row scrolled", () => {
        expect(visibleRange({ ...rows, scrollTop: 400, listTop: 0 }).first).toBe(5);
        expect(visibleRange({ ...rows, scrollTop: 800, listTop: 0 }).first).toBe(15);
    });

    it("subtracts what is drawn above the rows, so a lead does not shift the window", () => {
        // 600px of description, then the rows. Scrolled to where the first row sits at the top of the
        // viewport, the answer must be the same as scrolling to the top of a listing with no lead.
        expect(visibleRange({ ...rows, scrollTop: 600, listTop: 600 })).toEqual(
            visibleRange({ ...rows, scrollTop: 0, listTop: 0 })
        );
        // And scrolling one screen further moves it by exactly one screen of rows.
        expect(visibleRange({ ...rows, scrollTop: 1000, listTop: 600 }).first).toBe(5);
    });

    it("never starts before the first row, however far above the list the scroll is", () => {
        // The lead itself is being read: the scroller is above the rows entirely, which is a negative
        // offset into the list and must not become a negative index or an empty window.
        expect(visibleRange({ ...rows, scrollTop: 0, listTop: 600 })).toEqual({ first: 0, last: 20 });
    });

    it("stops at the end of the list rather than at a round number", () => {
        const range = visibleRange({ ...rows, scrollTop: 360, listTop: 0, count: 12 });
        expect(range.last).toBe(12);
    });

    it("holds the window on the last rows when the scroll is past the end of them", () => {
        // Which happens between two frames every time a search narrows a long list: the rows are
        // three and the scroller is still 100_000px down, because the browser clamps `scrollTop`
        // after the render rather than before it. An unclamped `first` slices past `last` — a listing
        // that has matches and shows nothing.
        expect(visibleRange({ ...rows, scrollTop: 100_000, listTop: 0, count: 12 })).toEqual({ first: 0, last: 12 });
        const long = visibleRange({ ...rows, scrollTop: 100_000, listTop: 0, count: 100 });
        expect(long.last).toBe(100);
        expect(long.first).toBe(80);
    });

    it("guesses a tall viewport before one has been measured", () => {
        // Zero is "not measured yet", not "no room": drawing nothing on the first paint is a listing
        // that is blank until something makes it scroll, which for a full pane may be never.
        expect(visibleRange({ ...rows, viewportHeight: 0, scrollTop: 0, listTop: 0 }).last).toBeGreaterThan(20);
    });
});
