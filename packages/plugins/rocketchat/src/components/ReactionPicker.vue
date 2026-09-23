<script setup lang="ts">
import ReactionGrid from "./ReactionGrid.vue";
import { PopoverContent } from "@note/ui/popover";
import { useTemplateRef } from "vue";

/**
 * The reaction grid as the popover the hover toolbar's smiley opens (`ReactionGrid` is the grid).
 *
 * **This is a `PopoverContent`, so it is not positioned here at all.** It used to be: `fixed`, with a
 * viewport rectangle passed down from the button that opened it, a `place` computed that chose above
 * or below from the room left in the window, a manual clamp against the right-hand edge, and two
 * capture-phase document listeners for Escape and for a pointer landing outside. Eighty lines, and
 * every one of them is something reka does — `side`/`align` with floating-ui's flip and shift, and a
 * dismissable layer that already knows about shadow roots and about being one of several open at
 * once. The header used to explain that the panel anchors its own *bottom* edge so it would not have
 * to measure a flex-wrapped grid that reports one height before its final layout and another after;
 * floating-ui measures after layout and repositions on resize, so the problem it was working around
 * is not there to work around.
 *
 * The one thing that did not come for free is the caret. reka focuses the panel itself on open, and
 * the fast way to a reaction is to type two letters of its name, so `open-auto-focus` is prevented and
 * the search box is focused instead. That is a **pointer's** fast path and is the reason this lives
 * here rather than in the grid: the phone's sheet draws the same grid and must not focus anything,
 * because a keyboard sliding up over a sheet takes the grid with it.
 */
defineProps<{
    /** What this account has already reacted with, so those read as pressed. */
    mine: string[];
}>();

const emit = defineEmits<{ pick: [emoji: string] }>();

const grid = useTemplateRef<InstanceType<typeof ReactionGrid>>("grid");
</script>

<template>
    <PopoverContent
        class="flex h-80 w-[18.5rem] flex-col overflow-hidden p-0"
        side="top"
        align="end"
        aria-label="React with"
        data-slot="reaction-picker"
        @open-auto-focus.prevent="grid?.focus()"
    >
        <ReactionGrid ref="grid" :mine="mine" @pick="emit('pick', $event)" />
    </PopoverContent>
</template>
