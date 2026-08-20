<script setup lang="ts">
import { BaseEdge, getBezierPath, Position, useVueFlow, type Position as PositionType } from "@vue-flow/core";
import type { WorkflowWaypoint } from "@note/protocol";
import { computed, ref } from "vue";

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
 * ### Three gestures, and the third is the one people look for
 *
 *  - **Drag a bend** to move it.
 *  - **Drag the hollow dot** in the middle of a segment to make a new bend there.
 *  - **Double-click a bend** to take it out. The alternative was a modifier-click, which is a thing
 *    that has to be told to somebody; a double-click on the handle you are already pointing at is the
 *    gesture people try first.
 *
 * The handles are drawn only when the wire is selected or hovered, because a canvas with a dot on
 * every segment of every wire is a canvas of dots.
 *
 * ### Writing on release, not per frame
 *
 * The same rule the node drag follows, for the same reason: the graph is a CRDT and a `pointermove`
 * handler that wrote to it would put a hundred entries in the log for one gesture, and a hundred
 * steps on the undo stack. So a drag in flight is local state ({@link dragging}) that the path reads
 * in preference to the document, and the document is written once on `pointerup`.
 */

const props = defineProps<{
    id: string;
    sourceX: number;
    sourceY: number;
    targetX: number;
    targetY: number;
    sourcePosition: PositionType;
    targetPosition: PositionType;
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

const waypoints = computed<WorkflowWaypoint[]>(() => dragging.value ?? props.data?.waypoints ?? []);

/** Every point the line passes through, ends included. The ends are the handles and are not editable. */
const points = computed<WorkflowWaypoint[]>(() => [
    { x: props.sourceX, y: props.sourceY },
    ...waypoints.value,
    { x: props.targetX, y: props.targetY }
]);

/**
 * The corner radius, and why the path is not just `L`-segments.
 *
 * A route that turns a right angle at every bend is legible but reads as a schematic; the rest of the
 * canvas is rounded, and a wire with hard corners looks like it belongs to a different program. Eight
 * pixels is small enough to keep an orthogonal route obviously orthogonal.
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
        const into = length(previous, corner);
        const out = length(corner, next);
        const r = Math.min(radius, into / 2, out / 2);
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

/**
 * The drawn path.
 *
 * A wire nobody has routed keeps the bezier it always had — this feature must not change how the
 * ninety per cent of wires that are a short hop between two columns look.
 */
const path = computed(() => {
    if (waypoints.value.length === 0) {
        return getBezierPath({
            sourceX: props.sourceX,
            sourceY: props.sourceY,
            targetX: props.targetX,
            targetY: props.targetY,
            sourcePosition: props.sourcePosition ?? Position.Right,
            targetPosition: props.targetPosition ?? Position.Left
        })[0];
    }
    return roundedPath(points.value);
});

/** Where a new bend would go: the middle of each segment. */
const midpoints = computed(() =>
    points.value.slice(0, -1).map((point, at) => {
        const next = points.value[at + 1]!;
        return { at, x: (point.x + next.x) / 2, y: (point.y + next.y) / 2 };
    })
);

const showHandles = computed(() => props.selected === true || hovered.value || dragging.value !== undefined);

/**
 * One drag, for both gestures.
 *
 * `insertAt` is what makes them one: moving bend *n* is a drag whose starting route is the one that is
 * there, and making a new bend in segment *n* is a drag whose starting route is the one that is there
 * *with a point spliced in at n*. After that first frame the two are identical, which is why there is
 * no second handler.
 *
 * The delta is divided by the zoom rather than projected, because a delta needs no origin: at 40% zoom
 * a pointer that has moved 100 screen pixels has moved 250 canvas ones, and that is the whole
 * conversion. Projecting would need the pane's rectangle, which is one more thing to be wrong.
 */
function startDrag(event: PointerEvent, index: number, insertAt?: { x: number; y: number }): void {
    event.stopPropagation();
    event.preventDefault();
    const target = event.currentTarget as SVGElement;
    const base = props.data?.waypoints ?? [];
    const initial = insertAt ? [...base.slice(0, index), { x: insertAt.x, y: insertAt.y }, ...base.slice(index)] : base;
    if (initial.length > 24) {
        return;
    }
    const from = { x: event.clientX, y: event.clientY };
    const anchor = initial[index]!;
    dragging.value = initial.map((point) => ({ ...point }));

    const move = (moved: PointerEvent): void => {
        const zoom = getViewport().zoom || 1;
        const next = [...dragging.value!];
        next[index] = {
            x: Math.round(anchor.x + (moved.clientX - from.x) / zoom),
            y: Math.round(anchor.y + (moved.clientY - from.y) / zoom)
        };
        dragging.value = next;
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
     * active-buttons state *for that element*, and these dots are conjured into existence by the very
     * hover that precedes the press — so a pointer that went down a frame before the circle existed
     * gets a capture request for an id the element never saw. It threw, the throw came out of a Vue
     * event handler, and the whole canvas unmounted with "plugin failed to render". One dropped frame
     * on a hover took the workflow off the screen.
     *
     * Listening on the window needs none of that and is what makes a fast drag work anyway: the moves
     * arrive wherever the pointer goes, including off the 8px dot it started on. The capture is still
     * worth asking for — it stops the pane from starting a selection rectangle underneath — so it is
     * asked for, and its failure is now the non-event it always should have been.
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

function removeBend(event: MouseEvent, index: number): void {
    event.stopPropagation();
    const base = props.data?.waypoints ?? [];
    props.data?.route?.(
        props.id,
        base.filter((_, at) => at !== index)
    );
}
</script>

<template>
    <!--
        `pointer-events: visibleStroke` on the drawn path and a fat transparent one behind it: a
        1.5px line is not something anybody can reliably click, and vue-flow's own interaction path
        is what every other edge in the library gets for the same reason.
    -->
    <BaseEdge
        :id="id"
        :path="path"
        :marker-end="markerEnd"
        :class="['workflow-wire', data?.control ? 'workflow-edge-control' : 'workflow-edge-data']"
    />

    <path
        :d="path"
        fill="none"
        stroke="transparent"
        stroke-width="18"
        class="workflow-wire-hit"
        @pointerenter="hovered = true"
        @pointerleave="hovered = false"
        @click.stop="data?.select?.(id)"
    />

    <g v-if="showHandles" class="workflow-wire-handles" @pointerleave="hovered = false">
        <!-- Where a new bend would go. Hollow, so it reads as an offer rather than as a thing. -->
        <circle
            v-for="mid in midpoints"
            :key="`add-${mid.at}`"
            :cx="mid.x"
            :cy="mid.y"
            r="4"
            class="workflow-wire-add"
            :data-testid="`workflow-wire-add-${id}-${mid.at}`"
            @pointerenter="hovered = true"
            @pointerdown="startDrag($event, mid.at, { x: mid.x, y: mid.y })"
        />

        <!-- The bends themselves. Filled, and draggable. -->
        <circle
            v-for="(point, at) in waypoints"
            :key="`bend-${at}`"
            :cx="point.x"
            :cy="point.y"
            r="5"
            class="workflow-wire-bend"
            :data-testid="`workflow-wire-bend-${id}-${at}`"
            @pointerenter="hovered = true"
            @pointerdown="startDrag($event, at)"
            @dblclick="removeBend($event, at)"
        >
            <title>Drag to move this bend, double-click to remove it</title>
        </circle>
    </g>
</template>
