<script setup lang="ts">
import { computed } from "vue";
import { besideControls, isDesktop } from "@/lib/window-controls";
import { activeDrag, endDrag, isContainerDrag } from "@/state/drag";
import { openInLayout } from "@/state/layout";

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
 * ### It takes a drop, and the region is what stopped it
 *
 * Where a strip stands in for a tab strip it has to behave like one, and the first thing a tab strip
 * does is open what is dropped on it. That could not work while the forty pixels were a drag region:
 * the region swallows `dragover` exactly as it swallows a press, so the strip was the one part of an
 * empty pane that refused a container. It gives the region up for as long as something is being
 * carried — nobody moves a window mid-drag — and has it back the moment the drag ends.
 *
 * Nothing at all in a browser, which is what `isDesktop` is for; the drop works there either way.
 * Except while the downloads button is drawn (ADR 0194), which can be in a browser too: it floats in
 * this corner, and without the strip it would sit on top of the start page's own content.
 */
const props = defineProps<{
    /** The pane a drop should open in. Absent on the start page, where there is no pane yet. */
    paneId?: string;
}>();

const carrying = computed(() => activeDrag.value !== undefined);

function onDragOver(event: DragEvent): void {
    if (!isContainerDrag(event)) {
        return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
    }
}

function onDrop(event: DragEvent): void {
    // Read from the shell-wide ref rather than `dataTransfer`, for the reason `TabStrip` gives: only
    // the flavour of a drag is legible during `dragover`, and the payload has to be known before then.
    // A tab dragged onto an empty pane is somebody else's business — the pane's own body takes that.
    const containerId = isContainerDrag(event) ? activeDrag.value?.containerId : undefined;
    if (!containerId) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    endDrag();
    // Permanent rather than a preview, for the reason `TabStrip` gives: dropping something on a strip
    // is asking for it to stay.
    openInLayout(containerId, { preview: false, ...(props.paneId ? { paneId: props.paneId } : {}) });
}
</script>

<template>
    <div
        v-if="isDesktop || besideControls > 0"
        class="h-10 shrink-0"
        :class="isDesktop && (carrying ? 'app-no-drag' : 'app-drag')"
        data-testid="layout-drag-strip"
        @dragenter="onDragOver"
        @dragover="onDragOver"
        @drop="onDrop"
    />
</template>
