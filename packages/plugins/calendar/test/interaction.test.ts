import { placeBeside, type Box } from "../src/lib/interaction.js";
import { describe, expect, it } from "vitest";

/**
 * Where the quick-create popup opens.
 *
 * It is placed against the event the grid has drawn rather than against the pointer, so the rule has
 * one job with two halves: never cover the block it is describing, and never leave the screen. The
 * measuring around it is DOM; this is the decision.
 */

/** A window the size of a maximised pane, and a popup the width `style.css` gives `.quick`. */
const ROOM = { width: 1500, height: 950 };
const POPUP = { width: 304, height: 229 };

function box(left: number, top: number, right: number, bottom: number): Box {
    return { left, top, right, bottom };
}

const overlaps = (at: { left: number; top: number }, target: Box): boolean =>
    at.left < target.right &&
    at.left + POPUP.width > target.left &&
    at.top < target.bottom &&
    at.top + POPUP.height > target.top;

describe("placeBeside", () => {
    it("opens to the right of a block, level with its top", () => {
        // A two-hour block in the middle of a week.
        const at = placeBeside(POPUP, box(600, 300, 760, 400), ROOM);
        expect(at).toEqual({ left: 770, top: 300 });
    });

    it("goes to the left when the right of the window has run out", () => {
        // The last column: 1341 + 10 + 304 would be past the edge.
        const at = placeBeside(POPUP, box(1341, 300, 1490, 420), ROOM);
        expect(at).toEqual({ left: 1027, top: 300 });
    });

    it("hangs under a bar that is wider than itself, rather than off at the edge of the window", () => {
        // A run across four days of a month, and the day view's single column, are both this shape:
        // beside it would be far away from it, and in the day view's case over the shell's sidebar.
        const at = placeBeside(POPUP, box(485, 424, 1159, 440), ROOM);
        expect(at).toEqual({ left: 485, top: 450 });
    });

    it("puts a wide bar's popup above it when there is no room below", () => {
        const at = placeBeside(POPUP, box(485, 880, 1159, 900), ROOM);
        expect(at).toEqual({ left: 485, top: 641 });
    });

    it("keeps the popup on screen when the block is at the bottom, without covering it", () => {
        // The Save button is the bottom of the popup: a placement that hangs off the fold has lost it.
        const block = box(1018, 831, 1175, 927);
        const at = placeBeside(POPUP, block, ROOM);
        expect(at.top + POPUP.height).toBeLessThanOrEqual(ROOM.height - 8);
        expect(at.top).toBeGreaterThanOrEqual(8);
        expect(overlaps(at, block)).toBe(false);
    });

    it("never covers the event, wherever in the window it was drawn", () => {
        for (const left of [0, 200, 700, 1200, 1400]) {
            for (const top of [0, 150, 500, 900]) {
                for (const size of [
                    { width: 150, height: 100 },
                    { width: 700, height: 18 }
                ]) {
                    const block = box(left, top, left + size.width, top + size.height);
                    expect(overlaps(placeBeside(POPUP, block, ROOM), block)).toBe(false);
                }
            }
        }
    });
});
