import { sideForBox, type Box } from "../src/lib/interaction.js";
import { describe, expect, it } from "vitest";

/**
 * Where the quick-create popup opens.
 *
 * It is placed against the event the grid has drawn rather than against the pointer, so that it never
 * covers the block it is describing. That used to be four candidate positions tried in turn and then
 * clamped to the window (`placeBeside`), and it is floating-ui's now — `flip` for the fallback, `shift`
 * for the clamp, and a placement that cannot overlap its own reference by construction.
 *
 * What is still ours is the *axis*, because it is a judgement about calendars rather than about boxes:
 * beside a tall sliver, underneath a wide bar. These are the cases that decided it.
 */

/** The popup is `w-76`, which is what `QuickCreate` passes. */
const WIDTH = 304;

function box(left: number, top: number, right: number, bottom: number): Box {
    return { left, top, right, bottom };
}

describe("sideForBox", () => {
    it("goes beside a two-hour block in a week column", () => {
        expect(sideForBox(box(600, 300, 760, 400), WIDTH)).toBe("right");
    });

    it("goes beside a block against the right-hand edge — flip decides which side, not this", () => {
        expect(sideForBox(box(1341, 300, 1490, 420), WIDTH)).toBe("right");
    });

    it("goes underneath an all-day run across a month row", () => {
        expect(sideForBox(box(485, 424, 1159, 440), WIDTH)).toBe("bottom");
    });

    it("goes underneath the day view's single wide column", () => {
        expect(sideForBox(box(485, 880, 1159, 900), WIDTH)).toBe("bottom");
    });

    it("switches axis exactly at the popup's own width", () => {
        expect(sideForBox(box(0, 0, WIDTH, 20), WIDTH)).toBe("right");
        expect(sideForBox(box(0, 0, WIDTH + 1, 20), WIDTH)).toBe("bottom");
    });
});
