import {
    DISMISS_FRACTION,
    FLING_VELOCITY,
    leaveDuration,
    swipeOpacity,
    swipeOutcome,
    STOPPED_MS,
    VelocityTracker
} from "@/lib/swipe-dismiss";
import { describe, expect, it } from "vitest";

/** The flick that throws a notification off the phone's Activity screen (`lib/swipe-dismiss.ts`). */

const WIDTH = 400;
const still = { x: 0, y: 0 };

/** A finger moving from `from` at `speed` px/ms, sampled every 16 ms for `ms`, then lifted. */
function drag(speed: number, ms: number, { from = 0, dy = 0 } = {}): VelocityTracker {
    const tracker = new VelocityTracker();
    for (let t = 0; t <= ms; t += 16) {
        tracker.add(t, from + speed * t, dy * t);
    }
    return tracker;
}

describe("the velocity", () => {
    it("is the finger's speed over a steady drag", () => {
        const velocity = drag(1.2, 160).velocity();
        expect(velocity.x).toBeCloseTo(1.2, 5);
        expect(velocity.y).toBeCloseTo(0, 5);
    });

    it("only looks at the last hundred milliseconds", () => {
        // Slow for half a second, then quick for the last 112 ms.
        const tracker = new VelocityTracker();
        let x = 0;
        for (let t = 0; t <= 500; t += 16) {
            tracker.add(t, x, 0);
            x += 0.1 * 16;
        }
        for (let t = 516; t <= 628; t += 16) {
            x += 2 * 16;
            tracker.add(t, x, 0);
        }
        expect(tracker.velocity().x).toBeCloseTo(2, 1);
    });

    it("is nothing when the finger stopped before it lifted", () => {
        const tracker = drag(2, 96);
        // Held still for 150 ms, then the lift arrives at the same place.
        tracker.add(96 + 150, 2 * 96, 0);
        expect(tracker.velocity().x).toBe(0);
    });

    it("is nothing when the lift repeats the last point after the finger rested", () => {
        const tracker = drag(2, 96);
        expect(tracker.release(96 + STOPPED_MS + 10, 2 * 96, 0).x).toBe(0);
    });

    it("is the drag's when the lift follows the last move at once", () => {
        // The usual lift: a frame after the last move, at the same place.
        expect(drag(2, 96).release(96 + 12, 2 * 96, 0).x).toBeCloseTo(2, 5);
    });

    it("counts a lift that moved as one more sample", () => {
        expect(drag(2, 96).release(112, 2 * 112, 0).x).toBeCloseTo(2, 5);
    });

    it("is nothing from a single sample, or none", () => {
        const tracker = new VelocityTracker();
        expect(tracker.velocity()).toEqual(still);
        tracker.add(0, 10, 10);
        expect(tracker.velocity()).toEqual(still);
    });

    it("starts again after a reset", () => {
        const tracker = drag(3, 80);
        tracker.reset();
        expect(tracker.velocity()).toEqual(still);
    });
});

describe("letting go", () => {
    it("springs back from a short slow drag", () => {
        expect(swipeOutcome({ offset: 60, width: WIDTH, velocity: { x: 0.1, y: 0 } })).toBe(0);
    });

    it("dismisses a slow drag past the threshold, towards the side it is on", () => {
        const past = WIDTH * DISMISS_FRACTION + 1;
        expect(swipeOutcome({ offset: past, width: WIDTH, velocity: still })).toBe(1);
        expect(swipeOutcome({ offset: -past, width: WIDTH, velocity: still })).toBe(-1);
    });

    it("dismisses a short quick flick", () => {
        // 40 px of travel — a tenth of the row — thrown at 1 px/ms.
        const velocity = drag(1, 48, { from: 0 }).velocity();
        expect(swipeOutcome({ offset: 40, width: WIDTH, velocity })).toBe(1);
        expect(swipeOutcome({ offset: -40, width: WIDTH, velocity: { x: -1, y: 0 } })).toBe(-1);
    });

    it("needs the flick to reach the escape velocity", () => {
        const slower = { x: FLING_VELOCITY * 0.9, y: 0 };
        expect(swipeOutcome({ offset: 40, width: WIDTH, velocity: slower })).toBe(0);
        const faster = { x: FLING_VELOCITY, y: 0 };
        expect(swipeOutcome({ offset: 40, width: WIDTH, velocity: faster })).toBe(1);
    });

    it("does not count a flick that is mostly downwards", () => {
        expect(swipeOutcome({ offset: 40, width: WIDTH, velocity: { x: 1, y: 1.5 } })).toBe(0);
    });

    it("brings the row back when flicked the other way, even from past the threshold", () => {
        expect(swipeOutcome({ offset: WIDTH * 0.5, width: WIDTH, velocity: { x: -1, y: 0 } })).toBe(0);
    });

    it("does nothing at rest or without a width", () => {
        expect(swipeOutcome({ offset: 0, width: WIDTH, velocity: { x: 2, y: 0 } })).toBe(0);
        expect(swipeOutcome({ offset: 50, width: 0, velocity: { x: 2, y: 0 } })).toBe(0);
    });
});

describe("the row on its way", () => {
    it("fades as it moves out, and is gone at sixty per cent", () => {
        expect(swipeOpacity(0, WIDTH)).toBe(1);
        expect(swipeOpacity(-WIDTH * 0.3, WIDTH)).toBeCloseTo(0.5, 5);
        expect(swipeOpacity(WIDTH * 0.6, WIDTH)).toBe(0);
        expect(swipeOpacity(WIDTH, WIDTH)).toBe(0);
    });

    it("leaves at the finger's speed, within bounds", () => {
        // 300 px to go at 2 px/ms.
        expect(leaveDuration(100, WIDTH, 2)).toBe(150);
        expect(leaveDuration(-100, WIDTH, -2)).toBe(150);
        // A very fast flick is still seen leaving; one let go at rest does not crawl.
        expect(leaveDuration(100, WIDTH, 50)).toBe(80);
        expect(leaveDuration(200, WIDTH, 0)).toBe(250);
    });
});
