<script setup lang="ts">
import { computed } from "vue";

/**
 * The line that says "it goes here" during a drag — between two rows in the sidebar, between two tabs
 * in a strip.
 *
 * It is drawn *between* the two things rather than on one of them. The obvious alternative, lighting
 * up the edge of the row the drop would land next to, is what this replaces: a row is a rounded
 * rectangle, so an inset shadow along one edge follows the corners round and reads as half a border
 * rather than as an insertion point.
 *
 * Positioned absolutely, so the element it marks needs to be a positioned box. It is inert to the
 * pointer: a drag is in progress and an element appearing under the cursor would fire `dragleave` on
 * the row that is drawing it.
 *
 * ## One boundary, one line — which is what {@link gap} is for
 *
 * Every list that draws this has two names for the same insertion point: it is `after` the row above
 * and `before` the row below, and which of the two a pointer gets is decided by a hit test on a
 * boundary somewhere in the space between them. The line has to land in the same place either way, or
 * the drag reads as offering two positions a hair apart and the person aims at neither.
 *
 * It only does that if the line is centred on the **space** between the boxes rather than parked on
 * the edge of whichever box happens to be drawing it. So the offset is half the gap plus half the
 * line's own thickness, and the caller states the gap because only the caller knows it: it is
 * `gap-1` in a tab strip and in the rail, and the 2px a row's 32px body leaves inside the sidebar's
 * 34px stride.
 *
 * That was the bug this prop exists to close. The offsets were hard-coded at 1px horizontally and 3px
 * vertically — the formula below for a gap of 0 and a gap of 4 — so the tabs were right by accident
 * and the sidebar's line jumped 2px as the pointer crossed the middle of a 2px gap. Measured in a
 * browser on 2026-09-06: `after` drew at y=742.0 and `before` at y=744.0 for one boundary.
 */
const props = defineProps<{
    orientation: "horizontal" | "vertical";
    /** Which edge of the parent to sit on: the top/left of it, or the bottom/right. */
    side: "start" | "end";
    /**
     * The distance in pixels between this box and the one the line points *at* — the flex gap, the
     * margin, whatever separates them. Zero when the two boxes touch.
     */
    gap: number;
}>();

/** Half the line's thickness: `h-0.5` / `w-0.5` below. Keep the two in step. */
const THICKNESS = 2;

/**
 * An inline style rather than a class, because the value is arithmetic. A Tailwind class assembled by
 * interpolation is not a class at all — the scanner never sees the string, so the rule is never
 * emitted, and the element carries a name for a declaration that does not exist.
 */
const offset = computed(() => `${-(props.gap / 2 + THICKNESS / 2)}px`);

const placement = computed(() =>
    props.orientation === "horizontal"
        ? { [props.side === "start" ? "top" : "bottom"]: offset.value }
        : { [props.side === "start" ? "left" : "right"]: offset.value }
);
</script>

<template>
    <span
        aria-hidden="true"
        data-slot="drop-line"
        class="pointer-events-none absolute z-10 rounded-full bg-brand"
        :class="orientation === 'horizontal' ? 'inset-x-1 h-0.5' : 'inset-y-1 w-0.5'"
        :style="placement"
    />
</template>
