<script setup lang="ts">
import { computed, ref, useTemplateRef } from "vue";

/**
 * The edge of a panel: a divider you can pull.
 *
 * It is one element in both states, which is the whole idea. Dragged inwards past the panel's collapse
 * threshold the panel closes; dragged outwards from a closed panel it opens again at the width you
 * pull it to. A closed panel that could only be reopened from the rail would make the gesture one-way,
 * and a one-way gesture is one people stop using.
 *
 * What it looks like is not decided here: `.note-resizer` in `index.css` is the one description of a
 * divider you can pull, shared with the border between two panes and restated inside the mail plugin.
 * This component owns the *behaviour* — the arithmetic, the collapse threshold, the click-to-toggle —
 * and nothing else.
 *
 * Three things use it, and `side` is the only thing that differs: the hierarchical sidebar on the
 * left, the agent on the right, and the **stacked sections inside the sidebar** (§6.2), where the
 * divider runs across rather than down. The arithmetic below is one axis and its mirror, picked by
 * `side` — a second component for the horizontal case would be this one with `clientX` spelled
 * `clientY`, which is how two dividers end up behaving differently by accident.
 */
const props = defineProps<{
    /** Which side of the divider the panel it resizes is on. */
    side: "left" | "right" | "top" | "bottom";
    /** Its current size in pixels along the axis this divider moves; 0 when it is closed. */
    width: number;
    /** For the `aria-valuemax` a separator is expected to publish. */
    max: number;
    /**
     * How small it may be dragged before it closes instead. Zero for a divider that only resizes —
     * a section header is its own way to collapse, so there is nothing for a threshold to add.
     */
    collapseAt: number;
    label: string;
    testid: string;
}>();

const emit = defineEmits<{ resize: [width: number]; toggle: [] }>();

const handle = useTemplateRef<HTMLElement>("handle");
const dragging = ref(false);

/** Which way the divider itself runs. A left/right panel has a vertical edge, and vice versa. */
const vertical = computed(() => props.side === "left" || props.side === "right");
/** Whether the panel is before the divider along that axis, so growing means the pointer moving on. */
const leading = computed(() => props.side === "left" || props.side === "top");

/**
 * The panel's *outer* edge, taken once when the drag starts. Read from the handle rather than from a
 * parent ref: the handle sits immediately beside the panel, so its own edge offset by the current
 * size is where the panel begins — and unlike a stored rect, that stays true however the window is
 * laid out. It is captured at the start because the handle itself moves as the drag goes on, and
 * measuring it again mid-drag would chase its own tail.
 */
let origin = 0;
let start = 0;
/** A drag proper, as opposed to a click that happened to land on the divider. */
let moved = false;

/** Where the pointer is along the axis this divider moves. */
function along(event: PointerEvent): number {
    return vertical.value ? event.clientX : event.clientY;
}

const sizeFrom = computed(() => (position: number) => (leading.value ? position - origin : origin - position));

function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0) {
        return;
    }
    const rect = handle.value?.getBoundingClientRect();
    if (!rect) {
        return;
    }
    const near = vertical.value ? rect.left : rect.top;
    const far = vertical.value ? rect.right : rect.bottom;
    origin = leading.value ? near - props.width : far + props.width;
    start = along(event);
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
    if (Math.abs(along(event) - start) > 3) {
        moved = true;
    }
    emit("resize", sizeFrom.value(along(event)));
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
    const step = (event.shiftKey ? 64 : 16) * (leading.value ? 1 : -1);
    const [less, more] = vertical.value ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
    switch (event.key) {
        case less:
            emit("resize", grow(-step));
            break;
        case more:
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
        :aria-orientation="vertical ? 'vertical' : 'horizontal'"
        :aria-label="label"
        :aria-valuenow="width"
        :aria-valuemin="0"
        :aria-valuemax="max"
        tabindex="0"
        class="note-resizer"
        :class="!vertical && 'note-resizer--horizontal'"
        :data-testid="testid"
        :data-dragging="dragging || undefined"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
        @keydown="onKeydown"
    />
</template>
