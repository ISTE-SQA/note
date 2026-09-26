<script setup lang="ts">
import { BaseEdge, useVueFlow } from "@vue-flow/core";
import type { WorkflowWaypoint } from "@note/protocol";
import { computed, ref } from "vue";
import { defaultRoute, orthogonal, pointsOf, runsOf, slideSegment, type Runs } from "../lib/route";

/**
 * One wire, and the bends somebody has put in it (Note.md §8.2, ADR 0037).
 *
 * ### Why a wire needs to be reroutable at all
 *
 * The canvas draws left to right, so most wires are a short hop between neighbouring columns and a
 * bezier is exactly right for them. The ones that are not are the ones that matter: a `done` wire
 * from the first step to the last, a branch's `else` rejoining four columns along. Those cross the
 * middle of the graph, and a curve between two handles goes **through** whatever is in the way — so
 * the one picture that most needed reading was the one that could not be read.
 *
 * Automatic routing alone does not fix it, because the layout is a suggestion: the moment somebody
 * drags a box the route ELK computed is about a graph that no longer exists. So both halves are here,
 * and they are deliberately the *same* field — `edge.waypoints` in the document. Tidying writes them,
 * a pointer edits them, and neither knows which put them there.
 *
 * ### One gesture: slide a segment
 *
 * The handles are on the **segments**, not on the corners, and there is nothing else to grab. The
 * first version had it the other way round — a dot on each corner, draggable anywhere, plus a hollow
 * dot on each segment that added one. It worked and it was wrong: a corner dragged freely takes its
 * two segments off the axis with it, so the first thing anybody did to a tidy orthogonal route was
 * turn it into a diagonal scribble, and there was no way to drag a corner that *kept* the right
 * angles. A corner is where two constraints meet; it has no free direction.
 *
 * A segment has exactly one, and it is the one worth having. A vertical segment slides sideways, a
 * horizontal one up and down, the corners at each end follow, and the route is still orthogonal
 * afterwards — because each neighbour was already perpendicular, so moving a corner along the
 * neighbour's own direction cannot tilt it. The grip is drawn as a bar across the segment, oriented
 * with it, and the cursor is the resize arrow for the axis it can actually move in: the handle looks
 * like what it does before it is touched.
 *
 * The arithmetic — including what happens at the two ends, which cannot move — is `route.ts`, tested
 * without a browser.
 *
 * ### Writing on release, not per frame
 *
 * The same rule the node drag follows, for the same reason: the graph is a CRDT and a `pointermove`
 * handler that wrote to it would put a hundred entries in the log for one gesture, and a hundred
 * steps on the undo stack. So a drag in flight is local state ({@link dragging}) that the path reads
 * in preference to the document, and the document is written once on `pointerup`.
 */

/**
 * A wire is three sibling elements — the drawn path, the fat one behind it, and the grips — so this
 * component has no single root for Vue to put stray attributes on.
 *
 * vue-flow hands an edge component its whole descriptor: twenty-odd props of which this one declares
 * the eight it uses. The rest have nowhere to land on a fragment, and Vue says so — once per edge, per
 * render, in the console:
 *
 * > Extraneous non-props attributes (sourceNode, targetNode, source, target, …) were passed to
 * > component but could not be automatically inherited because component renders fragment or text or
 * > teleport root nodes.
 *
 * It is a warning about a thing that is deliberate. `inheritAttrs: false` says so, and quiets a
 * console that a person debugging their own workflow has to read.
 */
defineOptions({ inheritAttrs: false });

const props = defineProps<{
    id: string;
    sourceX: number;
    sourceY: number;
    targetX: number;
    targetY: number;
    selected?: boolean;
    markerEnd?: string;
    data?: {
        waypoints?: WorkflowWaypoint[];
        control?: boolean;
        /** Written on release. Supplied by the canvas so this component never touches the document. */
        route?: (edgeId: string, waypoints: WorkflowWaypoint[]) => void;
        /** Clicking the wire selects it; the canvas decides what selection means. */
        select?: (edgeId: string) => void;
    };
}>();

const { getViewport } = useVueFlow();

const hovered = ref(false);
/** The route while a pointer is down on it. `undefined` means "read the document". */
const dragging = ref<WorkflowWaypoint[]>();

const stored = computed<WorkflowWaypoint[]>(() => dragging.value ?? props.data?.waypoints ?? []);

const source = computed<WorkflowWaypoint>(() => ({ x: props.sourceX, y: props.sourceY }));
const target = computed<WorkflowWaypoint>(() => ({ x: props.targetX, y: props.targetY }));

/**
 * The bends this wire actually has: the ones somebody put in it, or the ones it takes by default.
 *
 * A wire with nothing stored is **not** a straight line between two handles and never was — it used
 * to be a bezier and it is now a right-angled route, computed from where the two handles are right
 * now (`defaultRoute`). Derived rather than stored, so it cannot go stale: move either box and the
 * route is recomputed, which is the difference between a wire that follows its node and one that
 * stays bent around where the node used to be.
 */
const waypoints = computed<WorkflowWaypoint[]>(() =>
    stored.value.length > 0 ? stored.value : defaultRoute(source.value, target.value)
);

/**
 * Every point the line passes through, ends included, **squared up**.
 *
 * `orthogonal` is not belt-and-braces. A stored route is a fact about where the boxes were when it
 * was made — ELK's bends are a route between the ports it was told about, a person's are a route
 * between two handles that afternoon — and the ends of the line always follow their handles. So the
 * first and last hop go slanted the moment anything moves, and one of ELK's routes came back with a
 * long diagonal across the middle of the graph. Squaring the whole line at the point of drawing is
 * what makes "every wire on this canvas is orthogonal" true rather than aspirational.
 */
const points = computed(() => orthogonal(pointsOf(source.value, waypoints.value, target.value)));

/**
 * The corner radius, and why the path is not just `L`-segments.
 *
 * A route that turns a right angle at every corner is legible but reads as a schematic; the rest of
 * the canvas is rounded, and a wire with hard corners looks like it belongs to a different program.
 * Eight pixels is small enough to keep an orthogonal route obviously orthogonal.
 *
 * Clamped to half the shorter of the two segments it joins, because a radius larger than the segment
 * turns the arc inside out — which happens constantly on the short jogs ELK produces around a box.
 */
const radius = 8;

function roundedPath(all: WorkflowWaypoint[]): string {
    if (all.length < 3) {
        return `M ${all[0]!.x},${all[0]!.y} L ${all[all.length - 1]!.x},${all[all.length - 1]!.y}`;
    }
    const parts = [`M ${all[0]!.x},${all[0]!.y}`];
    for (let at = 1; at < all.length - 1; at += 1) {
        const previous = all[at - 1]!;
        const corner = all[at]!;
        const next = all[at + 1]!;
        const r = Math.min(radius, length(previous, corner) / 2, length(corner, next) / 2);
        if (r < 0.5) {
            parts.push(`L ${corner.x},${corner.y}`);
            continue;
        }
        const start = along(corner, previous, r);
        const end = along(corner, next, r);
        parts.push(`L ${start.x},${start.y}`, `Q ${corner.x},${corner.y} ${end.x},${end.y}`);
    }
    const last = all[all.length - 1]!;
    parts.push(`L ${last.x},${last.y}`);
    return parts.join(" ");
}

function length(a: WorkflowWaypoint, b: WorkflowWaypoint): number {
    return Math.hypot(b.x - a.x, b.y - a.y);
}

/** `distance` along the line from `from` towards `to`. */
function along(from: WorkflowWaypoint, to: WorkflowWaypoint, distance: number): WorkflowWaypoint {
    const total = length(from, to);
    if (total === 0) {
        return { x: from.x, y: from.y };
    }
    return { x: from.x + ((to.x - from.x) * distance) / total, y: from.y + ((to.y - from.y) * distance) / total };
}

/** The drawn path: right angles, softened at the corners. */
const path = computed(() => roundedPath(points.value));

/**
 * A grip per segment: where it sits, which way it lies, and which way it may be pushed.
 *
 * Every wire has segments now, including one nobody has touched, so a fresh wire is draggable in the
 * same way as a routed one — and dragging one of its default corners is what turns the derived route
 * into a stored one. The only wire with a single grip is a level one, which is a straight line and
 * has no orientation yet: dragging it is what decides one.
 */
const grips = computed(() =>
    points.value.slice(0, -1).map((point, at) => {
        const next = points.value[at + 1]!;
        const runs: Runs | undefined = points.value.length === 2 ? undefined : runsOf(point, next);
        return { at, x: (point.x + next.x) / 2, y: (point.y + next.y) / 2, runs };
    })
);

const showGrips = computed(() => props.selected === true || hovered.value || dragging.value !== undefined);

/** A bar lying along the segment, so the handle looks like the thing it slides. */
const gripSize = (runs: Runs | undefined): { width: number; height: number } =>
    runs === "vertical"
        ? { width: 5, height: 18 }
        : runs === "horizontal"
          ? { width: 18, height: 5 }
          : { width: 11, height: 11 };

/** The arrow for the axis the segment can actually move in. */
const gripCursor = (runs: Runs | undefined): string =>
    runs === "vertical" ? "ew-resize" : runs === "horizontal" ? "ns-resize" : "move";

/**
 * Sliding a segment.
 *
 * The delta is divided by the zoom rather than projected, because a delta needs no origin: at 40%
 * zoom a pointer that has moved 100 screen pixels has moved 250 canvas ones, and that is the whole
 * conversion. Projecting would need the pane's rectangle, which is one more thing to be wrong.
 *
 * `middleRuns` is fixed on the **first** frame that moves far enough to have a direction, and then
 * never re-read. It only matters for a wire that has no corners yet, where the drag is what decides
 * which way the Z it becomes lies: pulled sideways, its crossbar is vertical; pulled up or down, it is
 * horizontal. Deciding that afresh on every frame would flip the route end to end while a pointer
 * wandered near the diagonal.
 */
function startDrag(event: PointerEvent, segment: number): void {
    event.stopPropagation();
    event.preventDefault();
    const target = event.currentTarget as SVGElement;
    const from = { x: event.clientX, y: event.clientY };
    const base = points.value.map((point) => ({ ...point }));
    let middleRuns: Runs | undefined;

    const move = (moved: PointerEvent): void => {
        const zoom = getViewport().zoom || 1;
        const delta = { x: (moved.clientX - from.x) / zoom, y: (moved.clientY - from.y) / zoom };
        middleRuns ??=
            Math.hypot(delta.x, delta.y) < 3
                ? undefined
                : Math.abs(delta.x) >= Math.abs(delta.y)
                  ? "vertical"
                  : "horizontal";
        dragging.value = slideSegment(base, segment, delta, { ...(middleRuns && { middleRuns }) });
    };
    const stop = (): void => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", stop);
        window.removeEventListener("pointercancel", stop);
        try {
            target.releasePointerCapture(event.pointerId);
        } catch {
            // Nothing to release; see the note on capturing below.
        }
        const routed = dragging.value;
        dragging.value = undefined;
        if (routed) {
            props.data?.route?.(props.id, routed);
        }
    };

    /*
     * The gesture is tracked on the **window**, and the capture is a nicety on top of it.
     *
     * Tracking on the handle alone needs the capture to have succeeded, and `setPointerCapture`
     * throws `InvalidStateError` more readily than its name suggests: the pointer has to be in the
     * active-buttons state *for that element*, and these grips are conjured into existence by the
     * very hover that precedes the press — so a pointer that went down a frame before the grip
     * existed gets a capture request for an id the element never saw. It threw, the throw came out of
     * a Vue event handler, and the whole canvas unmounted with "plugin failed to render". One dropped
     * frame on a hover took the workflow off the screen.
     *
     * Listening on the window needs none of that and is what makes a fast drag work anyway: the moves
     * arrive wherever the pointer goes, including off the small bar it started on. The capture is
     * still worth asking for — it stops the pane from starting a selection rectangle underneath — so
     * it is asked for, and its failure is now the non-event it always should have been.
     */
    try {
        target.setPointerCapture(event.pointerId);
    } catch {
        // The pane may start a rubber-band selection under the drag; the drag itself still works.
    }
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
}
</script>

<template>
    <BaseEdge
        :id="id"
        :path="path"
        :marker-end="markerEnd"
        :class="['workflow-wire', data?.control ? 'workflow-edge-control' : 'workflow-edge-data']"
    />

    <!--
        The hit path and the grips share **one** hover, on the group around them, and that is not
        tidiness.

        They used to have their own: `pointerenter`/`pointerleave` on the fat path, and a second
        `pointerenter` on each grip so that moving onto one did not immediately dismiss it. Moving from
        the path to a grip therefore fired *leave* on the path and *enter* on the grip, in that order,
        against two handlers that disagreed — and the wire could be left with `hovered` stuck true
        after the pointer had gone. The visible result is grips on wires nobody is pointing at,
        accumulating one wire at a time until something forces a re-render.

        `pointerenter`/`pointerleave` on a `<g>` are exactly the right primitive: they fire when the
        pointer enters *any* descendant and when it leaves *all* of them, so the path and the grips are
        one hover target and moving between them is not an event at all.
    -->
    <g @pointerenter="hovered = true" @pointerleave="hovered = false">
        <!--
            A fat transparent path behind the drawn one: a 1.5px line is not something anybody can
            reliably click, and vue-flow's own edges carry an interaction path for the same reason.
        -->
        <path
            :d="path"
            fill="none"
            stroke="transparent"
            stroke-width="18"
            class="workflow-wire-hit"
            @click.stop="data?.select?.(id)"
        />

        <g v-if="showGrips" class="workflow-wire-grips">
            <rect
                v-for="grip in grips"
                :key="grip.at"
                :x="grip.x - gripSize(grip.runs).width / 2"
                :y="grip.y - gripSize(grip.runs).height / 2"
                :width="gripSize(grip.runs).width"
                :height="gripSize(grip.runs).height"
                rx="2.5"
                class="workflow-wire-grip"
                :style="{ cursor: gripCursor(grip.runs) }"
                :data-testid="`workflow-wire-grip-${id}-${grip.at}`"
                :data-runs="grip.runs ?? 'free'"
                @pointerdown="startDrag($event, grip.at)"
            >
                <title>Drag to move this part of the wire</title>
            </rect>
        </g>
    </g>
</template>

<style scoped>
/*
 * The two things this component draws itself, as opposed to the ones vue-flow draws for it.
 *
 * That distinction is the whole reason these are here and the `.vue-flow__*` rules are still in
 * `style.css`: those reach into a tree this plugin did not write, where a scope id never lands. The
 * hit path and the grips are a `<path>` and a `<rect>` in the template above, so they can be scoped —
 * and they are the only part of the wire's appearance that is not on the element already.
 *
 * `pointer-events: stroke` is what keeps a transparent 18px path clickable along the line without
 * making its bounding box swallow everything behind it, and Tailwind has no utility for it.
 */
.workflow-wire-hit {
    pointer-events: stroke;
    cursor: pointer;
}

.workflow-wire-grip {
    pointer-events: all;
    fill: var(--brand);
    stroke: var(--background);
    stroke-width: 1.5;
    opacity: 0.75;
    transition: opacity 100ms ease;
}

.workflow-wire-grip:hover {
    opacity: 1;
}
</style>
