<script setup lang="ts">
import { activeDrag } from "@/state/drag";
import { computed, ref, useTemplateRef } from "vue";

/**
 * The divider between two panes: a line you can pull, in either orientation.
 *
 * It is the sibling of `PanelResizer` — the edge of the sidebar and of the agent panel — and it is
 * deliberately built the same way rather than out of a splitter library. The pane tree is *ours*: a
 * split is inserted and removed while the window is on screen, and every library splitter this shell
 * has been through reads its panels' sizes and order once, when they mount, so a pane arriving beside
 * two others silently rescaled them (see the note in `LayoutNode.vue`). What is left to own is small:
 * turn a gesture into an offset, and let the node above turn the offset into sizes.
 *
 * So this component knows *how far* the divider was pulled and nothing else — not what is either side
 * of it, not what the sizes are, not what the minimum is. `LayoutNode` owns that arithmetic because
 * only it knows the group's own box.
 *
 * `orientation` is the orientation of the **line**: `vertical` between panes side by side, `horizontal`
 * between panes stacked. Which is also the orientation ARIA wants on a separator, and the opposite of
 * the axis its group is laid out along.
 */
const props = defineProps<{
    orientation: "vertical" | "horizontal";
    /** The share of the group the pane *before* this divider has, for the value a separator publishes. */
    value: number;
    label: string;
}>();

const emit = defineEmits<{
    /** A gesture has begun: the sizes as they are now are the ones every offset is measured against. */
    start: [];
    /** How far the divider has been pulled from where the gesture started, in pixels along its axis. */
    resize: [offset: number];
}>();

const handle = useTemplateRef<HTMLElement>("handle");
const dragging = ref(false);

/**
 * While something is being dragged across the shell, the divider is not there at all.
 *
 * Its hit strip is deliberately wider than the line — a one-pixel target is a target nobody hits —
 * and it sits above the panes either side, which is right for a pointer and wrong for a drop. The
 * edge of a pane is exactly where somebody aims a tab they mean to split the window with, and for the
 * four pixels nearest the border that aim landed on the divider, which accepts nothing: the drop zone
 * the pane was drawing went out as the pointer arrived at the place it was drawn for.
 */
const carrying = computed(() => activeDrag.value !== undefined);

/** Where the pointer went down. Offsets are measured from here rather than from the last frame, so a
 *  drag past a pane's minimum stays put until the pointer comes back rather than drifting. */
let origin = 0;

const axisOf = computed(
    () => (event: { clientX: number; clientY: number }) =>
        props.orientation === "vertical" ? event.clientX : event.clientY
);

function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0) {
        return;
    }
    origin = axisOf.value(event);
    dragging.value = true;
    handle.value?.setPointerCapture(event.pointerId);
    emit("start");
    // Stops the drag from selecting the text of the panes it passes over.
    event.preventDefault();
}

function onPointerMove(event: PointerEvent): void {
    if (dragging.value) {
        emit("resize", axisOf.value(event) - origin);
    }
}

function onPointerUp(event: PointerEvent): void {
    if (!dragging.value) {
        return;
    }
    dragging.value = false;
    handle.value?.releasePointerCapture(event.pointerId);
}

/**
 * Arrow keys move the divider, in the same pixel steps the side panels use. A separator that can only
 * be dragged does not exist for anyone working from the keyboard, and the panes either side of it are
 * the two halves of a window somebody may well be reading in.
 */
function onKeydown(event: KeyboardEvent): void {
    const step = event.shiftKey ? 64 : 16;
    const [back, forward] = props.orientation === "vertical" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
    if (event.key !== back && event.key !== forward) {
        return;
    }
    event.preventDefault();
    // Each press is its own gesture: the baseline is wherever the divider is now.
    emit("start");
    emit("resize", event.key === forward ? step : -step);
}
</script>

<template>
    <div
        ref="handle"
        role="separator"
        :aria-orientation="orientation"
        :aria-label="label"
        :aria-valuenow="Math.round(value)"
        :aria-valuemin="0"
        :aria-valuemax="100"
        tabindex="0"
        class="note-resizer"
        :class="[orientation === 'horizontal' && 'note-resizer--horizontal', carrying && 'pointer-events-none']"
        data-testid="pane-resizer"
        :data-dragging="dragging || undefined"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
        @keydown="onKeydown"
    />
</template>
