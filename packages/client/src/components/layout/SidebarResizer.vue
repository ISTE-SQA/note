<script setup lang="ts">
import {
    resizeSidebar,
    sidebarCollapseAt,
    sidebarMaxWidth,
    sidebarVisible,
    sidebarWidth,
    toggleSidebar
} from "@/state/shell";
import { computed, ref, useTemplateRef } from "vue";

/**
 * The edge between the sidebar and the panes: a divider you can pull.
 *
 * It is one element in both states, which is the whole idea. Dragged left past
 * {@link sidebarCollapseAt} the sidebar closes; dragged right from a closed sidebar it opens again at
 * the width you pull it to. A closed sidebar that could only be reopened from the rail would make the
 * gesture one-way, and a one-way gesture is one people stop using.
 *
 * The hit area is wider than the line — a one-pixel target is a target nobody hits — and it is drawn
 * as a box that overlaps both sides rather than by thickening the border, so the layout does not
 * shift by four pixels the moment this component decides to be grabbable.
 */
const handle = useTemplateRef<HTMLElement>("handle");
const dragging = ref(false);

/**
 * The x of the sidebar's *left* edge, taken once when the drag starts. Read from the handle rather
 * than from a parent ref: the handle sits immediately right of the sidebar, so its own left edge
 * minus the current width is where the sidebar begins — and unlike a stored rect, that stays true
 * however the window is laid out. It is captured at the start because the handle itself moves as the
 * drag goes on, and measuring it again mid-drag would chase its own tail.
 */
let origin = 0;
let startX = 0;
/** A drag proper, as opposed to a click that happened to land on the divider. */
let moved = false;

const width = computed(() => (sidebarVisible.value ? sidebarWidth.value : 0));

function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0) {
        return;
    }
    const rect = handle.value?.getBoundingClientRect();
    if (!rect) {
        return;
    }
    origin = rect.left - width.value;
    startX = event.clientX;
    moved = false;
    dragging.value = true;
    handle.value?.setPointerCapture(event.pointerId);
    // Stops the drag from selecting the sidebar's text on the way past it.
    event.preventDefault();
}

function onPointerMove(event: PointerEvent): void {
    if (!dragging.value) {
        return;
    }
    if (Math.abs(event.clientX - startX) > 3) {
        moved = true;
    }
    resizeSidebar(event.clientX - origin);
}

function onPointerUp(event: PointerEvent): void {
    if (!dragging.value) {
        return;
    }
    dragging.value = false;
    handle.value?.releasePointerCapture(event.pointerId);
    if (!moved) {
        // A click, not a drag. The divider is right where the eye already is when the sidebar is in
        // the way, so it toggles — the same thing the rail's mark does, without crossing the window.
        toggleSidebar();
    }
}

/** Arrow keys move the edge; Enter and Space toggle it. A separator that can only be dragged is a
 *  separator that does not exist for anyone navigating by keyboard. */
function onKeydown(event: KeyboardEvent): void {
    const step = event.shiftKey ? 64 : 16;
    switch (event.key) {
        case "ArrowLeft":
            resizeSidebar(width.value - step);
            break;
        case "ArrowRight":
            resizeSidebar(Math.max(width.value, sidebarCollapseAt) + step);
            break;
        case "Enter":
        case " ":
            toggleSidebar();
            break;
        default:
            return;
    }
    event.preventDefault();
}
</script>

<template>
    <div
        ref="handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the sidebar"
        :aria-valuenow="width"
        :aria-valuemin="0"
        :aria-valuemax="sidebarMaxWidth"
        tabindex="0"
        class="group relative w-px shrink-0 cursor-col-resize bg-border focus-visible:outline-none"
        data-testid="sidebar-resizer"
        :data-dragging="dragging || undefined"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
        @keydown="onKeydown"
    >
        <!-- The part that is actually grabbable, and the line that lights up while it is. Both are
             absolutely positioned so neither takes part in the layout: the column stays one pixel
             wide whatever this is doing. -->
        <span class="absolute inset-y-0 -left-1 -right-1 z-20" />
        <span
            class="pointer-events-none absolute inset-y-0 -left-px -right-px bg-brand opacity-0 transition-opacity duration-150 group-hover:opacity-70 group-focus-visible:opacity-100"
            :class="dragging && 'opacity-100'"
        />
    </div>
</template>
