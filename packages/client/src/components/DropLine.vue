<script setup lang="ts">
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
 */
defineProps<{
    orientation: "horizontal" | "vertical";
    /** Which edge of the parent to sit on: the top/left of it, or the bottom/right. */
    side: "start" | "end";
}>();
</script>

<template>
    <span
        aria-hidden="true"
        data-slot="drop-line"
        class="pointer-events-none absolute z-10 rounded-full bg-brand"
        :class="
            orientation === 'horizontal'
                ? ['inset-x-1 h-0.5', side === 'start' ? '-top-px' : '-bottom-px']
                : ['inset-y-1 w-0.5', side === 'start' ? '-left-[3px]' : '-right-[3px]']
        "
    />
</template>
