<script setup lang="ts">
import { isDesktop } from "@/lib/window-controls";

/**
 * The strip along the top of the window that a person grabs to move it, where there is no tab strip
 * to do that job (ADR 0002).
 *
 * The desktop app has no title bar, so the drag region is the shell's own furniture — `TabStrip`
 * carries `app-region: drag` and that was the whole arrangement. It leaves two states with no
 * draggable pixel anywhere: a pane whose last tab has just been closed, and an account with no
 * workspace yet. In both the window could not be moved at all, and the platform's own buttons were
 * painted over the top of the start page.
 *
 * The start page cannot carry the region itself. A draggable region swallows every event inside it —
 * that is why `TabStrip` opts each of its controls back out — so the buttons and the search box on
 * the start page would stop responding. What stands in is the tab strip's own forty pixels, drawn
 * empty: nothing to look at, and the corner the window buttons need is no longer somebody else's.
 *
 * Nothing at all in a browser, which is what `isDesktop` is for.
 */
</script>

<template>
    <div v-if="isDesktop" class="app-drag h-10 shrink-0" data-testid="layout-drag-strip" />
</template>
