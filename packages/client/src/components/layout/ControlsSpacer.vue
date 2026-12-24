<script setup lang="ts">
import { controlsOnLeft } from "@/lib/window-controls";

/**
 * The room a column on the left of the window leaves for the buttons above it (ADR 0002).
 *
 * On macOS the traffic lights are over the rail and reach past it into the sidebar, so both columns
 * start below them, by the forty pixels the tab strip beside them is tall. Those pixels move the
 * window, as the empty run of the tab strip does. Nothing at all on any other platform, in a browser,
 * or in full screen, where macOS takes the buttons away.
 *
 * The negative margin takes back the columns' own `py-1.5`: the forty pixels are counted from the
 * edge of the window.
 */
</script>

<template>
    <div
        v-if="controlsOnLeft"
        class="app-drag -mt-1.5 h-10 w-full shrink-0"
        data-testid="window-controls-spacer"
        aria-hidden="true"
    />
</template>
