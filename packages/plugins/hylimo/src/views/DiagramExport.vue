<script setup lang="ts">
import DiagramView from "./DiagramView.vue";
import type { ContainerContext } from "@note/plugin-api";

/**
 * The exportable projection of a diagram (§5, D13) — and it is the ordinary view, told it is being
 * exported.
 *
 * Every other plugin here has an export component that is a *second*, static rendering of the same
 * data. A diagram cannot have one: it is laid out by a language server running in a worker, so a
 * static projection would be a second layout engine that could disagree with the first about where
 * every box goes. So this is the same component with the source pane closed.
 *
 * What it adds is the render service's contract, which `DiagramView` had never implemented:
 * `data-export-ready` once the layout engine has reported the drawing's extent, and
 * `data-export-error` for a program that draws nothing. Without them every diagram export — PNG, PDF
 * and SVG alike — waited out the page's twenty-second timeout and failed saying the view never
 * reported itself ready, which is exactly what was happening and says nothing about why.
 *
 * The **SVG** export does not photograph what this mounts; it takes the element (`src/index.ts`,
 * `toExportBytes`). This is what puts it on the page.
 */
defineProps<{ ctx: ContainerContext }>();
</script>

<template>
    <DiagramView :ctx="ctx" for-export />
</template>
