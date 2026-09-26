import { describe, expect, it } from "vitest";
import type { WorkflowWaypoint } from "@note/protocol";
import { defaultRoute, freeAxis, orthogonal, pointsOf, runsOf, simplify, slideSegment } from "../src/lib/route.js";

/**
 * Bending a wire (ADR 0037).
 *
 * The whole point of putting the handles on the segments rather than on the corners is that a segment
 * has one legal direction, so a route stays orthogonal however much it is dragged. That is a claim
 * about numbers and it is asserted here rather than looked at: `isOrthogonal` is applied to the output
 * of every case below, because a rule that holds for the cases somebody thought of and not for the
 * one they did not is exactly the rule that produces a diagonal scribble in front of a user.
 */

const source: WorkflowWaypoint = { x: 0, y: 0 };
const target: WorkflowWaypoint = { x: 400, y: 200 };

/** Every segment runs along an axis. The tolerance matches `route.ts`'s own. */
function isOrthogonal(points: readonly WorkflowWaypoint[]): boolean {
    for (let at = 0; at < points.length - 1; at += 1) {
        const a = points[at]!;
        const b = points[at + 1]!;
        if (Math.abs(a.x - b.x) > 0.75 && Math.abs(a.y - b.y) > 0.75) {
            return false;
        }
    }
    return true;
}

/** The canonical Z between the two ends: out, across, in. What a first drag produces. */
function zRoute(at: number): WorkflowWaypoint[] {
    return [
        { x: at, y: source.y },
        { x: at, y: target.y }
    ];
}

describe("which way a segment runs", () => {
    it("answers exactly for an axis-aligned segment", () => {
        expect(runsOf({ x: 0, y: 0 }, { x: 50, y: 0 })).toBe("horizontal");
        expect(runsOf({ x: 0, y: 0 }, { x: 0, y: 50 })).toBe("vertical");
    });

    it("answers by the longer side for a diagonal one, which is what elk's rounding leaves", () => {
        expect(runsOf({ x: 0, y: 0 }, { x: 90, y: 1 })).toBe("horizontal");
        expect(runsOf({ x: 0, y: 0 }, { x: 1, y: 90 })).toBe("vertical");
    });

    it("moves along the axis it does not run in", () => {
        expect(freeAxis("horizontal")).toBe("y");
        expect(freeAxis("vertical")).toBe("x");
    });
});

describe("sliding a segment", () => {
    it("turns a straight wire into a Z, along the axis the drag chose", () => {
        const points = pointsOf(source, [], target);

        const sideways = slideSegment(points, 0, { x: 60, y: 4 }, { middleRuns: "vertical" });
        expect(sideways).toEqual(zRoute(260));
        expect(isOrthogonal(pointsOf(source, sideways, target))).toBe(true);

        const upwards = slideSegment(points, 0, { x: 4, y: -60 }, { middleRuns: "horizontal" });
        expect(upwards).toEqual([
            { x: source.x, y: 40 },
            { x: target.x, y: 40 }
        ]);
        expect(isOrthogonal(pointsOf(source, upwards, target))).toBe(true);
    });

    it("slides the middle segment of a Z and keeps every angle square", () => {
        const points = pointsOf(source, zRoute(200), target);
        // Segment 1 is the vertical one in the middle; it may only move in x.
        const slid = slideSegment(points, 1, { x: -70, y: 55 });
        expect(slid).toEqual(zRoute(130));
        expect(isOrthogonal(pointsOf(source, slid, target))).toBe(true);
    });

    it("adds a corner rather than dragging the wire off its handle", () => {
        const points = pointsOf(source, zRoute(200), target);
        // Segment 0 touches the source and runs horizontally, so it may only move in y — and the
        // source cannot come with it.
        const slid = slideSegment(points, 0, { x: 0, y: -90 });

        expect(slid).toEqual([
            { x: source.x, y: -90 },
            { x: 200, y: -90 },
            { x: 200, y: target.y }
        ]);
        const whole = pointsOf(source, slid, target);
        expect(whole[0]).toEqual(source);
        expect(whole[whole.length - 1]).toEqual(target);
        expect(isOrthogonal(whole)).toBe(true);
    });

    it("does the same at the target end", () => {
        const points = pointsOf(source, zRoute(200), target);
        const slid = slideSegment(points, 2, { x: 0, y: 60 });

        expect(slid).toEqual([
            { x: 200, y: source.y },
            { x: 200, y: 260 },
            { x: target.x, y: 260 }
        ]);
        expect(isOrthogonal(pointsOf(source, slid, target))).toBe(true);
    });

    it("is a pure function of the delta, so a dropped frame cannot make it drift", () => {
        const points = pointsOf(source, zRoute(200), target);
        const once = slideSegment(points, 1, { x: -70, y: 0 });
        const inSteps = [-10, -30, -50, -70].reduce(
            (_, x) => slideSegment(points, 1, { x, y: 0 }),
            [] as WorkflowWaypoint[]
        );
        expect(inSteps).toEqual(once);
    });

    it("leaves a route alone when the drag is put back where it started", () => {
        const points = pointsOf(source, zRoute(200), target);
        expect(slideSegment(points, 1, { x: 0, y: 0 })).toEqual(zRoute(200));
    });

    it("refuses a segment that is not there rather than inventing one", () => {
        const points = pointsOf(source, zRoute(200), target);
        expect(slideSegment(points, 9, { x: 40, y: 0 })).toEqual(zRoute(200));
        expect(slideSegment(points, -1, { x: 40, y: 0 })).toEqual(zRoute(200));
    });

    it("keeps a long route orthogonal wherever it is pushed", () => {
        // Four corners, and every segment dragged both ways by an awkward amount.
        const start: WorkflowWaypoint[] = [
            { x: 80, y: 0 },
            { x: 80, y: -60 },
            { x: 300, y: -60 },
            { x: 300, y: 200 }
        ];
        const points = pointsOf(source, start, target);
        for (let segment = 0; segment < points.length - 1; segment += 1) {
            for (const delta of [
                { x: 37, y: -19 },
                { x: -83, y: 121 }
            ]) {
                const slid = slideSegment(points, segment, delta);
                const whole = pointsOf(source, slid, target);
                expect(isOrthogonal(whole), `segment ${segment} by ${JSON.stringify(delta)}`).toBe(true);
                expect(whole[0]).toEqual(source);
                expect(whole[whole.length - 1]).toEqual(target);
            }
        }
    });
});

describe("simplifying a route", () => {
    it("drops a corner that is not a turn, so sliding back leaves no trace", () => {
        expect(simplify([source, { x: 100, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 200 }, target])).toEqual([
            { x: 200, y: 0 },
            { x: 200, y: 200 }
        ]);
    });

    it("drops a corner sitting on its neighbour", () => {
        expect(simplify([source, { x: 200, y: 0 }, { x: 200, y: 0.2 }, { x: 200, y: 200 }, target])).toEqual([
            { x: 200, y: 0 },
            { x: 200, y: 200 }
        ]);
    });

    it("never drops the ends, which are handles on node cards", () => {
        const straight = simplify([source, { x: 200, y: 100 }, target]);
        expect(straight).toEqual([{ x: 200, y: 100 }]);
    });

    it("caps what a drag may write, because the protocol caps what a wire may hold", () => {
        // Thirty genuine corners: a staircase, so nothing is collinear and nothing is a duplicate.
        const stairs = Array.from({ length: 30 }, (_, at) => ({ x: at * 10, y: at % 2 === 0 ? 0 : 40 }));
        expect(simplify([source, ...stairs, target]).length).toBeLessThanOrEqual(24);
    });
});

/**
 * The route a wire takes before anybody bends it.
 *
 * Derived rather than stored, which is the property being tested here as much as the shape: these
 * are pure functions of two handle positions, so a wire that has not been touched cannot be bent
 * around where a box used to be — there is nothing remembered to go stale.
 */
describe("the default route", () => {
    it("is a straight line when the target is level and to the right", () => {
        expect(defaultRoute({ x: 0, y: 100 }, { x: 300, y: 100 })).toEqual([]);
    });

    it("is a Z with its crossbar halfway, going forwards", () => {
        expect(defaultRoute({ x: 0, y: 0 }, { x: 300, y: 120 })).toEqual([
            { x: 150, y: 0 },
            { x: 150, y: 120 }
        ]);
    });

    /**
     * The case a Z gets wrong: the target is to the *left*, so a crossbar at the midpoint would run
     * back through both boxes. It goes out, along a lane between them, and in from the left.
     */
    it("is an S when the target is behind the source", () => {
        expect(defaultRoute({ x: 300, y: 0 }, { x: 0, y: 200 }, { gap: 20 })).toEqual([
            { x: 320, y: 0 },
            { x: 320, y: 100 },
            { x: -20, y: 100 },
            { x: -20, y: 200 }
        ]);
    });

    it("takes the S for a target level with it but behind, which a straight line would cross", () => {
        expect(defaultRoute({ x: 300, y: 50 }, { x: 0, y: 50 })).not.toEqual([]);
    });

    it("gives every hop a right angle", () => {
        for (const target of [
            { x: 300, y: 120 },
            { x: 0, y: 200 },
            { x: -50, y: -80 },
            { x: 20, y: 5 }
        ]) {
            const points = pointsOf({ x: 0, y: 0 }, defaultRoute({ x: 0, y: 0 }, target), target);
            for (let at = 1; at < points.length; at += 1) {
                const dx = Math.abs(points[at]!.x - points[at - 1]!.x);
                const dy = Math.abs(points[at]!.y - points[at - 1]!.y);
                expect(Math.min(dx, dy)).toBeLessThan(1);
            }
        }
    });
});

/**
 * Squaring a route up.
 *
 * Two things make a nearly-orthogonal route, and both are ordinary: ELK's bends are a route between
 * the ports *it* was told about rather than between the handles the wire is drawn from, and a stored
 * route's ends follow their handles when a box moves while its bends stay put.
 */
describe("squaring a route up", () => {
    const square = (points: { x: number; y: number }[]) => {
        const out = orthogonal(points);
        for (let at = 1; at < out.length; at += 1) {
            const dx = Math.abs(out[at]!.x - out[at - 1]!.x);
            const dy = Math.abs(out[at]!.y - out[at - 1]!.y);
            expect(Math.min(dx, dy), `hop ${at} of ${JSON.stringify(out)}`).toBeLessThan(1);
        }
        return out;
    };

    it("leaves an already-square route alone", () => {
        const route = [
            { x: 0, y: 0 },
            { x: 50, y: 0 },
            { x: 50, y: 80 },
            { x: 120, y: 80 }
        ];
        expect(orthogonal(route)).toEqual(route);
    });

    it("adds the corner a diagonal hop is missing", () => {
        expect(
            square([
                { x: 0, y: 0 },
                { x: 100, y: 60 }
            ])
        ).toEqual([
            { x: 0, y: 0 },
            { x: 0, y: 60 },
            { x: 100, y: 60 }
        ]);
    });

    /** The last hop arrives horizontally whatever came before it: the input handle is on the left. */
    it("arrives horizontally", () => {
        const out = square([
            { x: 0, y: 0 },
            { x: 40, y: 0 },
            { x: 120, y: 90 }
        ]);
        expect(out[out.length - 2]!.y).toBe(90);
    });

    it("never moves either end", () => {
        const messy = [
            { x: 5, y: 7 },
            { x: 90, y: 40 },
            { x: 130, y: 41 },
            { x: 200, y: 130 }
        ];
        const out = square(messy);
        expect(out[0]).toEqual(messy[0]);
        expect(out[out.length - 1]).toEqual(messy[messy.length - 1]);
    });

    /**
     * The case found on the canvas: a tidied route with a 260-by-64 diagonal across the middle of it.
     * It squares up to a plain Z — and to *four* points rather than five, because the corner the
     * diagonal was aiming at turns out to be collinear once the route is square, and `simplify` takes
     * it out. A route with no redundant corners in it is what the grips are placed along.
     */
    it("squares up the long diagonal a tidy left behind, and keeps no corner it does not need", () => {
        expect(
            square([
                { x: 0, y: 0 },
                { x: 40, y: 0 },
                { x: 300, y: 64 },
                { x: 340, y: 64 }
            ])
        ).toEqual([
            { x: 0, y: 0 },
            { x: 40, y: 0 },
            { x: 40, y: 64 },
            { x: 340, y: 64 }
        ]);
    });
});
