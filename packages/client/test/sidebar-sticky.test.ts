import {
    MAX_PINNED,
    offsetToClear,
    pinnedRows,
    stackBottom,
    stickyCap,
    stickyShape,
    type PinnedRow,
    type StickyShape
} from "@/components/sidebar/sticky";
import { describe, expect, it } from "vitest";

/**
 * The arithmetic behind the rows pinned at the top of the sidebar. It is all index and offset — the
 * virtual list never measures a row — so it can be checked here exhaustively rather than by scrolling a
 * browser, and the properties at the end are what the eye would otherwise have to catch: no row drawn
 * twice, no stack that is not a path, and no jump as the list moves a pixel at a time.
 */

const S = 34;

/** A tree written as one depth per line, the way `flattenTree` hands it to the list. */
function shapeOf(depths: readonly number[]): StickyShape {
    return stickyShape(depths.map((depth) => ({ depth })));
}

/** One open folder at the top with `count` leaves in it, then `after` top-level leaves. */
function bigFolder(count: number, after = 0): number[] {
    return [0, ...Array.from({ length: count }, () => 1), ...Array.from({ length: after }, () => 0)];
}

function indices(pinned: readonly PinnedRow[]): number[] {
    return pinned.map((row) => row.index);
}

describe("stickyShape", () => {
    it("reads each row's parent and the end of its subtree off the depths", () => {
        // 0 A
        // 1   B
        // 2     c
        // 3   d
        // 4 E
        const shape = shapeOf([0, 1, 2, 1, 0]);
        expect([...shape.parent]).toEqual([-1, 0, 1, 0, -1]);
        expect([...shape.last]).toEqual([3, 2, 2, 3, 4]);
    });

    it("runs an open level at the end of the list to its last row", () => {
        const shape = shapeOf([0, 1, 1, 2]);
        expect([...shape.last]).toEqual([3, 1, 3, 3]);
    });

    it("is empty for no rows", () => {
        expect(shapeOf([]).parent.length).toBe(0);
    });
});

describe("pinnedRows", () => {
    it("pins nothing before the list has been scrolled", () => {
        const shape = shapeOf(bigFolder(100));
        expect(pinnedRows(shape, 0, S, 5)).toEqual([]);
        expect(pinnedRows(shape, -4, S, 5)).toEqual([]);
    });

    it("pins an open folder once its own row has gone and its children are still showing", () => {
        const shape = shapeOf(bigFolder(1000));
        expect(pinnedRows(shape, 1, S, 5)).toEqual([{ index: 0, top: 0 }]);
        expect(pinnedRows(shape, 500 * S + 7, S, 5)).toEqual([{ index: 0, top: 0 }]);
    });

    it("does not pin a row whose real line starts exactly at the top", () => {
        // A leaf, then an open folder at index 1. At offset 1·S the folder's own row *is* the top line.
        const shape = shapeOf([0, 0, 1, 1, 1]);
        expect(pinnedRows(shape, S, S, 5)).toEqual([]);
        expect(pinnedRows(shape, S + 1, S, 5)).toEqual([{ index: 1, top: 0 }]);
    });

    it("pins nothing over a leaf at the top level", () => {
        const shape = shapeOf([0, 0, 0, 0, 0]);
        expect(pinnedRows(shape, 2 * S + 3, S, 5)).toEqual([]);
    });

    it("stacks nested open levels outermost first, each in its own slot", () => {
        // A ⊃ B ⊃ 200 leaves.
        const shape = shapeOf([0, 1, ...Array.from({ length: 200 }, () => 2)]);
        expect(pinnedRows(shape, 50 * S, S, 5)).toEqual([
            { index: 0, top: 0 },
            { index: 1, top: S }
        ]);
    });

    it("lets the next sibling push the pinned row out, pixel for pixel", () => {
        // A holds rows 1–10; Z, at 11, is A's next sibling.
        const shape = shapeOf(bigFolder(10, 1));
        // The last child at the very top: A still holds its slot.
        expect(pinnedRows(shape, 10 * S, S, 5)).toEqual([{ index: 0, top: 0 }]);
        // Ten pixels further, the last child is ten pixels off the top and A goes with it — its
        // bottom edge is exactly Z's top.
        const pushed = pinnedRows(shape, 10 * S + 10, S, 5);
        expect(pushed).toEqual([{ index: 0, top: -10 }]);
        expect(pushed[0]!.top + S).toBe(11 * S - (10 * S + 10));
        // Z at the top: A has gone.
        expect(pinnedRows(shape, 11 * S, S, 5)).toEqual([]);
    });

    it("pushes only the inner level when it ends inside the outer one", () => {
        // A ⊃ (B ⊃ rows 2–11), then c at 12 and 88 more of A's children.
        const shape = shapeOf([0, 1, ...Array.from({ length: 10 }, () => 2), ...Array.from({ length: 89 }, () => 1)]);
        const offset = 10 * S + 10;
        expect(pinnedRows(shape, offset, S, 5)).toEqual([
            { index: 0, top: 0 },
            { index: 1, top: S - 10 }
        ]);
        // B's bottom meets c's top.
        expect(S - 10 + S).toBe(12 * S - offset);
    });

    it("keeps the outermost levels when the stack is full", () => {
        // Seven levels, each the first child of the last, then a long run inside the deepest.
        const depths = [0, 1, 2, 3, 4, 5, 6, ...Array.from({ length: 100 }, () => 7)];
        const shape = shapeOf(depths);
        expect(indices(pinnedRows(shape, 60 * S, S, 5))).toEqual([0, 1, 2, 3, 4]);
        expect(indices(pinnedRows(shape, 60 * S, S, 3))).toEqual([0, 1, 2]);
        expect(pinnedRows(shape, 60 * S, S, 0)).toEqual([]);
    });

    it("skips straight to the level that holds the visible rows when the ones between are leaves", () => {
        // A holds 30 leaves and then B, which is open with 30 leaves of its own.
        const depths = [0, ...Array.from({ length: 30 }, () => 1), 1, ...Array.from({ length: 30 }, () => 2)];
        const shape = shapeOf(depths);
        // Inside A's leaves: only A.
        expect(indices(pinnedRows(shape, 10 * S, S, 5))).toEqual([0]);
        // Inside B's: A, then B under it.
        expect(indices(pinnedRows(shape, 40 * S, S, 5))).toEqual([0, 31]);
    });
});

describe("stickyCap", () => {
    it("is five rows, or 40% of the box, whichever is fewer", () => {
        expect(stickyCap(800, 34)).toBe(MAX_PINNED);
        expect(stickyCap(200, 34)).toBe(2);
        expect(stickyCap(600, 46)).toBe(5);
        expect(stickyCap(300, 46)).toBe(2);
        expect(stickyCap(60, 34)).toBe(0);
        expect(stickyCap(0, 34)).toBe(0);
    });
});

describe("offsetToClear", () => {
    it("leaves the offset alone when the row is below the stack", () => {
        const shape = shapeOf(bigFolder(1000));
        expect(offsetToClear(shape, 510, 500 * S, S, 5)).toBe(500 * S);
    });

    it("scrolls a row out from under its pinned parent", () => {
        const shape = shapeOf(bigFolder(1000));
        // Row 500 is at the very top, under A's copy.
        const target = offsetToClear(shape, 500, 500 * S, S, 5);
        expect(target).toBe(499 * S);
        expect(500 * S - target).toBeGreaterThanOrEqual(stackBottom(pinnedRows(shape, target, S, 5), S));
    });

    it("keeps a margin when asked", () => {
        const shape = shapeOf([0, 1, ...Array.from({ length: 200 }, () => 2)]);
        const target = offsetToClear(shape, 100, 100 * S, S, 5, S);
        const covered = stackBottom(pinnedRows(shape, target, S, 5), S);
        expect(100 * S - target).toBeGreaterThanOrEqual(covered + S);
    });

    it("never goes above the top", () => {
        const shape = shapeOf(bigFolder(10));
        expect(offsetToClear(shape, 1, S + 5, S, 5, S)).toBe(0);
    });
});

/* --- properties --------------------------------------------------------------------------------- */

/** A deterministic generator, so a failure names a seed that reproduces it. */
function random(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 2 ** 32;
    };
}

/** A random valid flat tree: each row is at most one level deeper than the one before it. */
function randomDepths(next: () => number, length: number): number[] {
    const depths: number[] = [];
    let depth = 0;
    for (let index = 0; index < length; index += 1) {
        const roll = next();
        if (roll < 0.25) {
            depth += 1;
        } else if (roll < 0.45) {
            depth = Math.floor(next() * (depth + 1));
        }
        if (index === 0) {
            depth = 0;
        }
        depths.push(depth);
    }
    return depths;
}

describe("pinnedRows, over random trees", () => {
    const seeds = Array.from({ length: 40 }, (_, seed) => seed + 1);

    it.each(seeds)("draws a path of ancestors, none of them over its own line (seed %i)", (seed) => {
        const next = random(seed);
        const depths = randomDepths(next, 150);
        const shape = shapeOf(depths);
        for (let offset = 0; offset < depths.length * S; offset += 7) {
            const pinned = pinnedRows(shape, offset, S, 5);
            expect(pinned.length).toBeLessThanOrEqual(5);
            for (const [slot, row] of pinned.entries()) {
                // A path: each pinned row is the parent of the next.
                if (slot > 0) {
                    expect(shape.parent[row.index]).toBe(pinned[slot - 1]!.index);
                }
                // An open level, and its real line is above the slot its copy is drawn in — so the real
                // line is behind the stack, never showing beneath it as a second copy.
                expect(shape.last[row.index]).toBeGreaterThan(row.index);
                expect(row.index * S - offset).toBeLessThan(slot * S);
                // Drawn in its slot, or pushed part of the way out of it — never lower, never gone.
                expect(row.top).toBeLessThanOrEqual(slot * S);
                expect(row.top).toBeGreaterThan(slot * S - S);
                // The first row showing under the stack is inside the innermost pinned level, or is the
                // sibling pushing it out.
            }
            const innermost = pinned.at(-1);
            if (innermost && pinned.length < 5) {
                const below = Math.floor((offset + stackBottom(pinned, S) - 1) / S);
                if (below < depths.length && innermost.top === (pinned.length - 1) * S) {
                    expect(below).toBeLessThanOrEqual(shape.last[innermost.index]!);
                }
            }
        }
    });

    it.each(seeds)("moves continuously as the list scrolls a pixel at a time (seed %i)", (seed) => {
        const next = random(seed);
        const depths = randomDepths(next, 80);
        const shape = shapeOf(depths);
        let before = pinnedRows(shape, 0, S, 5);
        for (let offset = 1; offset < depths.length * S; offset += 1) {
            const now = pinnedRows(shape, offset, S, 5);
            const was = new Map(before.map((row) => [row.index, row.top]));
            const is = new Map(now.map((row) => [row.index, row.top]));
            for (const row of now) {
                const previous = was.get(row.index);
                if (previous !== undefined) {
                    // Still pinned: it moved by at most the pixel the list did.
                    expect(Math.abs(row.top - previous)).toBeLessThanOrEqual(1);
                } else {
                    // Newly pinned: it takes over from its own line, which was right there.
                    expect(Math.abs(row.top - (row.index * S - offset))).toBeLessThanOrEqual(1);
                }
            }
            for (const row of before) {
                if (!is.has(row.index)) {
                    // Unpinned: either pushed all the way out of its slot, or its own line has come
                    // back to exactly where the copy was. Either way nothing visible jumps.
                    const slot = before.indexOf(row);
                    const pushedOut = row.top <= slot * S - S + 1;
                    const handedBack = Math.abs(row.top - (row.index * S - (offset - 1))) <= 1;
                    expect(pushedOut || handedBack).toBe(true);
                }
            }
            before = now;
        }
    });
});
