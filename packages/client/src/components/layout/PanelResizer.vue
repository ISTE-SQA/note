<script setup lang="ts">
import { computed, ref, useTemplateRef } from "vue";

/**
 * The edge of a side panel: a divider you can pull.
 *
 * It is one element in both states, which is the whole idea. Dragged inwards past the panel's collapse
 * threshold the panel closes; dragged outwards from a closed panel it opens again at the width you
 * pull it to. A closed panel that could only be reopened from the rail would make the gesture one-way,
 * and a one-way gesture is one people stop using.
 *
 * The hit area is wider than the line — a one-pixel target is a target nobody hits — and it is drawn
 * as a box that overlaps both sides rather than by thickening the border, so the layout does not shift
 * by four pixels the moment this component decides to be grabbable.
 *
 * Both of the shell's panels use it: the hierarchical sidebar on the left and the agent on the right.
 * `side` is which side of this divider the panel is on, and it is the only thing that differs — the
 * arithmetic below is mirrored, not duplicated.
 */
const props = defineProps<{
    /** Which side of the divider the panel occupies. */
    side: "left" | "right";
    /** Its current width in pixels; 0 when it is closed. */
    width: number;
    /** For the `aria-valuemax` a separator is expected to publish. */
    max: number;
    /** How narrow it may be dragged before it closes instead. */
    collapseAt: number;
    label: string;
    testid: string;
}>();

const emit = defineEmits<{ resize: [width: number]; toggle: [] }>();

const handle = useTemplateRef<HTMLElement>("handle");
const dragging = ref(false);

/**
 * The x of the panel's *outer* edge, taken once when the drag starts. Read from the handle rather than
 * from a parent ref: the handle sits immediately beside the panel, so its own edge offset by the
 * current width is where the panel begins — and unlike a stored rect, that stays true however the
 * window is laid out. It is captured at the start because the handle itself moves as the drag goes on,
 * and measuring it again mid-drag would chase its own tail.
 */
let origin = 0;
let startX = 0;
/** A drag proper, as opposed to a click that happened to land on the divider. */
let moved = false;

const widthFrom = computed(() => (x: number) => (props.side === "left" ? x - origin : origin - x));

function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0) {
        return;
    }
    const rect = handle.value?.getBoundingClientRect();
    if (!rect) {
        return;
    }
    origin = props.side === "left" ? rect.left - props.width : rect.right + props.width;
    startX = event.clientX;
    moved = false;
    dragging.value = true;
    handle.value?.setPointerCapture(event.pointerId);
    // Stops the drag from selecting the panel's text on the way past it.
    event.preventDefault();
}

function onPointerMove(event: PointerEvent): void {
    if (!dragging.value) {
        return;
    }
    if (Math.abs(event.clientX - startX) > 3) {
        moved = true;
    }
    emit("resize", widthFrom.value(event.clientX));
}

function onPointerUp(event: PointerEvent): void {
    if (!dragging.value) {
        return;
    }
    dragging.value = false;
    handle.value?.releasePointerCapture(event.pointerId);
    if (!moved) {
        // A click, not a drag. The divider is right where the eye already is when the panel is in the
        // way, so it toggles — the same thing the rail's button does, without crossing the window.
        emit("toggle");
    }
}

/**
 * Arrow keys move the edge; Enter and Space toggle it. A separator that can only be dragged is a
 * separator that does not exist for anyone navigating by keyboard.
 */
function onKeydown(event: KeyboardEvent): void {
    const step = (event.shiftKey ? 64 : 16) * (props.side === "left" ? 1 : -1);
    switch (event.key) {
        case "ArrowLeft":
            emit("resize", grow(-step));
            break;
        case "ArrowRight":
            emit("resize", grow(step));
            break;
        case "Enter":
        case " ":
            emit("toggle");
            break;
        default:
            return;
    }
    event.preventDefault();
}

/** Widening starts from the collapse threshold, so one keypress reopens a closed panel. */
function grow(delta: number): number {
    return delta > 0 ? Math.max(props.width, props.collapseAt) + delta : props.width + delta;
}
</script>

<template>
    <div
        ref="handle"
        role="separator"
        aria-orientation="vertical"
        :aria-label="label"
        :aria-valuenow="width"
        :aria-valuemin="0"
        :aria-valuemax="max"
        tabindex="0"
        class="group relative w-px shrink-0 cursor-col-resize bg-border focus-visible:outline-none"
        :data-testid="testid"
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
            class="pointer-events-none absolute inset-y-0 -left-px -right-px bg-brand-ink opacity-0 transition-opacity duration-150 group-hover:opacity-70 group-focus-visible:opacity-100"
            :class="dragging && 'opacity-100'"
        />
    </div>
</template>
