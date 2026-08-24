import type { WorkflowWaypoint } from "@note/protocol";

/**
 * The arithmetic of bending a wire (ADR 0054).
 *
 * Separate from `WorkflowEdgeWire.vue` because it is arithmetic: "a right angle stays a right angle",
 * "dragging a segment back where it came from leaves no trace" and "the ends never move" are claims
 * about numbers, and a canvas is the one place they cannot honestly be checked. The component keeps
 * the pointer handling; everything below is a pure function of a route and a delta.
 *
 * ### A route is a list of corners, and it is orthogonal
 *
 * The stored `waypoints` are the *interior* corners. The drawn line is `[source, ...waypoints,
 * target]`, and both ends are handles on node cards — so they move when their node moves and can
 * never be dragged directly. Everything here works on the whole list and hands back only the middle.
 *
 * ### Segments, not points
 *
 * The first version put a handle on each corner and let it be dragged anywhere. That is the obvious
 * design and it is the wrong one: a corner dragged freely takes its two segments off the axis with
 * it, so the first thing a person does to a tidy orthogonal route is make it a diagonal scribble.
 * There is no way to drag a corner that *keeps* the right angles, because a corner is exactly the
 * place where the two constraints meet.
 *
 * A **segment** has one degree of freedom and it is the useful one. A vertical segment slides
 * sideways; a horizontal one slides up and down; the corners at each end follow, and every angle in
 * the route is still a right angle because each neighbouring segment was already perpendicular — so
 * moving a corner *along* its neighbour's direction cannot tilt it. This is how every orthogonal
 * diagram editor works, and it is why: it is the only handle whose whole range of motion is legal.
 *
 * ### The ends are fixed, so sliding the first segment inserts a corner
 *
 * Sliding the segment that touches the source would detach the wire from its handle. What happens
 * instead is that a corner is **added** at the source, and the wire leaves the handle along the other
 * axis to reach the slid segment. That is the same move a person would make by hand, and it is why
 * this cannot be "move both endpoints of the segment" and stop there.
 */

/** Which way a segment runs. */
export type Runs = "horizontal" | "vertical";

/** Two points are the same corner if they are this close. Also the tolerance for "already aligned". */
const epsilon = 0.75;

/** The protocol's cap, applied here so a drag can never write more than the wire may hold. */
const maxWaypoints = 24;

/**
 * Which way a segment runs.
 *
 * An axis-aligned segment answers exactly. A diagonal one — ELK's rounding, or a route stored before
 * this existed — answers by its longer side, which is the direction a reader would call it and
 * therefore the one whose perpendicular a pointer will push.
 */
export function runsOf(a: WorkflowWaypoint, b: WorkflowWaypoint): Runs {
    return Math.abs(b.x - a.x) >= Math.abs(b.y - a.y) ? "horizontal" : "vertical";
}

/** The axis a segment is free to move along: the one it does *not* run in. */
export function freeAxis(runs: Runs): "x" | "y" {
    return runs === "horizontal" ? "y" : "x";
}

/** The whole drawn line, ends included. */
export function pointsOf(
    source: WorkflowWaypoint,
    waypoints: readonly WorkflowWaypoint[],
    target: WorkflowWaypoint
): WorkflowWaypoint[] {
    return [source, ...waypoints.map((point) => ({ ...point })), target];
}

/**
 * Slides one segment of a route sideways, and gives back the new interior corners.
 *
 * `delta` is the whole pointer movement since the drag began, in canvas units, and `points` is the
 * route as it stood **when the drag began** — not as it stands now. Both together mean the result is
 * a pure function of where the pointer is, so a drag cannot accumulate rounding error or drift when
 * a frame is dropped.
 *
 * A route with no corners at all is the interesting case: there is one segment, it is a bezier
 * between two handles, and it has no orthogonal structure to preserve. Dragging it therefore
 * *creates* the structure — a Z with two corners: out of the source, across, and into the target.
 *
 * `middleRuns` is the direction of that Z's crossbar, and it is the caller's to decide because it
 * follows from the drag rather than from the route: pull the wire sideways and the crossbar is
 * vertical, pull it up or down and the crossbar is horizontal. It is passed in rather than derived so
 * that it can be fixed on the first frame of the gesture — recomputed per frame, the whole route
 * would flip end to end whenever a pointer wandered near the diagonal.
 */
export function slideSegment(
    points: readonly WorkflowWaypoint[],
    segment: number,
    delta: WorkflowWaypoint,
    options: { middleRuns?: Runs } = {}
): WorkflowWaypoint[] {
    if (points.length < 2 || segment < 0 || segment > points.length - 2) {
        return points.slice(1, -1).map((point) => ({ ...point }));
    }

    const source = points[0]!;
    const target = points[points.length - 1]!;

    // A straight wire has nothing to slide, so the drag builds the Z it would have to become.
    if (points.length === 2) {
        const runs = options.middleRuns ?? runsOf(source, target);
        return runs === "horizontal"
            ? simplify([
                  source,
                  { x: source.x, y: midpoint(source, target).y + delta.y },
                  { x: target.x, y: midpoint(source, target).y + delta.y },
                  target
              ])
            : simplify([
                  source,
                  { x: midpoint(source, target).x + delta.x, y: source.y },
                  { x: midpoint(source, target).x + delta.x, y: target.y },
                  target
              ]);
    }

    const a = points[segment]!;
    const b = points[segment + 1]!;
    const axis = freeAxis(runsOf(a, b));
    // The segment's own coordinate on its free axis. Averaged rather than taken from one end, so a
    // slightly-diagonal segment slides from where it looks like it is rather than from one corner.
    const where = (a[axis] + b[axis]) / 2 + delta[axis];

    const middle = points.slice(1, -1).map((point) => ({ ...point }));
    // Indices into `middle`; -1 means "this end of the segment is the source", `middle.length` means
    // "it is the target". Both are read before anything is inserted, because inserting shifts them.
    const first = segment - 1;
    const last = segment;
    const touchesSource = first < 0;
    const touchesTarget = last >= middle.length;

    if (!touchesSource) {
        middle[first]![axis] = where;
    }
    if (!touchesTarget) {
        middle[last]![axis] = where;
    }
    // The wire has to stay on its handle, so the corner that would have moved is added instead: the
    // wire now leaves the handle along the other axis and turns onto the slid segment.
    if (touchesSource) {
        middle.unshift(axis === "y" ? { x: source.x, y: where } : { x: where, y: source.y });
    }
    if (touchesTarget) {
        middle.push(axis === "y" ? { x: target.x, y: where } : { x: where, y: target.y });
    }

    return simplify([source, ...middle, target]);
}

/**
 * Takes the corners out of a route that are not corners.
 *
 * Two of them, and both happen constantly rather than as edge cases:
 *
 *  - **A corner on top of its neighbour**, which a slide produces whenever a segment is pushed flush
 *    against the next one along.
 *  - **A corner that is not a turn** — three points in a row sharing an x or a y. This is what makes
 *    the gesture reversible: sliding a segment back to where it started leaves the route it started
 *    as, with no leftover collinear points quietly accumulating in the document every time somebody
 *    changes their mind.
 *
 * The ends are never dropped: they are handles on node cards, and a route that lost them would be a
 * wire attached to nothing.
 */
export function simplify(points: readonly WorkflowWaypoint[]): WorkflowWaypoint[] {
    const kept = points.map((point) => ({ x: round(point.x), y: round(point.y) }));

    for (let at = kept.length - 2; at >= 1; at -= 1) {
        const previous = kept[at - 1]!;
        const point = kept[at]!;
        const next = kept[at + 1]!;
        const duplicate = near(point, previous) || near(point, next);
        const straightX = close(previous.x, point.x) && close(point.x, next.x);
        const straightY = close(previous.y, point.y) && close(point.y, next.y);
        if (duplicate || straightX || straightY) {
            kept.splice(at, 1);
        }
    }

    return kept.slice(1, -1).slice(0, maxWaypoints);
}

/**
 * The route a wire takes when nobody has bent it.
 *
 * Every wire on this canvas is orthogonal now, including one drawn a second ago — which is a change
 * from the bezier that used to be the default, and the reason is that the two were never really
 * alternatives. A curve and a right-angled route are different *pictures of the same graph*, and a
 * canvas that drew some wires one way and some the other was asking a reader to notice a distinction
 * that means nothing: a wire was curved because nobody had touched it, which is not a fact about the
 * workflow. After a tidy it was worse — ELK returns no bends for a wire it did not need to bend, so
 * one wire in a freshly tidied graph stayed a curve among six square ones.
 *
 * This is derived, never stored. That is the half that matters for a graph somebody is still moving
 * around: an unbent wire has no route of its own to go stale, so it is simply recomputed from wherever
 * its two handles now are, and moving a box cannot leave a wire bent around where the box used to be.
 *
 * Three shapes, and which one is used depends only on where the ends are:
 *
 *  - **level and forwards** — a straight line, and no corners at all;
 *  - **forwards** — a Z: out of the source, across at the midpoint, into the target;
 *  - **backwards** — an S, because the target is to the *left* of the source and a Z would run back
 *    through both boxes: out to the right, along a lane between the two, and in from the left.
 *
 * Both ends are assumed to be on the sides they are on everywhere in this editor: outputs on the
 * right, inputs on the left (`WorkflowNodeCard`).
 */
export function defaultRoute(
    source: WorkflowWaypoint,
    target: WorkflowWaypoint,
    options: { gap?: number } = {}
): WorkflowWaypoint[] {
    const gap = options.gap ?? 24;
    const forwards = target.x - source.x;
    if (forwards > 0 && close(source.y, target.y)) {
        return [];
    }
    if (forwards >= gap * 2) {
        const x = round((source.x + target.x) / 2);
        return [
            { x, y: round(source.y) },
            { x, y: round(target.y) }
        ];
    }
    const y = round((source.y + target.y) / 2);
    const out = round(source.x + gap);
    const back = round(target.x - gap);
    return [
        { x: out, y: round(source.y) },
        { x: out, y },
        { x: back, y },
        { x: back, y: round(target.y) }
    ];
}

/**
 * Makes every hop of a route a right angle, by adding the corners it is missing.
 *
 * Two things produce a route that is nearly orthogonal and not quite, and both are ordinary rather
 * than exceptional:
 *
 *  - **ELK's bend points.** They are a route between the ports *it* was told about, and the wire is
 *    drawn between the handles vue-flow has measured. The two agree to within a pixel or so most of
 *    the time and occasionally do not agree at all — a bend that assumed a different port left one
 *    wire in a tidied graph with a 260-by-64 diagonal across the middle of it.
 *  - **A stored route whose node has moved.** The ends follow their handles and the bends do not, so
 *    the first and last hops go slanted.
 *
 * The corner inserted is the one that keeps the turn: after a horizontal hop the route goes vertical
 * first, and vice versa, so a route that was orthogonal stays the shape it was. The first hop leaves
 * the source **horizontally** and the last enters the target **horizontally**, because that is the
 * side both handles are on and a wire arriving at a dot from above reads as missing it.
 */
export function orthogonal(points: readonly WorkflowWaypoint[]): WorkflowWaypoint[] {
    if (points.length < 2) {
        return points.map((point) => ({ ...point }));
    }
    const out: WorkflowWaypoint[] = [{ ...points[0]! }];
    // The direction the previous hop ran in. The wire leaves its handle sideways, so the first
    // insertion behaves as though a horizontal hop came before it.
    let previous: Runs = "horizontal";
    for (let at = 1; at < points.length; at += 1) {
        const from = out[out.length - 1]!;
        const to = points[at]!;
        const last = at === points.length - 1;
        if (close(from.x, to.x)) {
            previous = "vertical";
        } else if (close(from.y, to.y)) {
            previous = "horizontal";
        } else {
            // The last hop has to arrive horizontally whatever came before it, so its corner is the
            // one that puts the vertical first.
            const verticalFirst: boolean = last || previous === "horizontal";
            out.push(verticalFirst ? { x: from.x, y: to.y } : { x: to.x, y: from.y });
            previous = verticalFirst ? "horizontal" : "vertical";
        }
        out.push({ ...to });
    }
    return [out[0]!, ...simplify(out), out[out.length - 1]!];
}

function midpoint(a: WorkflowWaypoint, b: WorkflowWaypoint): WorkflowWaypoint {
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function near(a: WorkflowWaypoint, b: WorkflowWaypoint): boolean {
    return close(a.x, b.x) && close(a.y, b.y);
}

function close(a: number, b: number): boolean {
    return Math.abs(a - b) <= epsilon;
}

function round(value: number): number {
    return Math.round(value * 100) / 100;
}
