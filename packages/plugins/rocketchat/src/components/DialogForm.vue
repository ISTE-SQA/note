<script setup lang="ts">
import { ScrollArea } from "@note/ui/scroll-area";

/**
 * The form of a dialog that makes something (`NewChannelDialog`, `NewDiscussionDialog`): its fields in
 * one column that scrolls inside the dialog's 80vh, with room kept for their focus rings. `submit` is
 * the form's own, already prevented.
 */
const emit = defineEmits<{ submit: [] }>();
</script>

<template>
    <form class="flex min-h-0 flex-col" @submit.prevent="emit('submit')">
        <!-- The dialog is only *max*-height, so the viewport's `100%` has nothing definite to resolve
             against and the form drew at full length over the footer in a short window. The bound
             is on the viewport, in `vh`: the dialog's 80vh less its header, footer and gaps. -->
        <ScrollArea class="min-h-0 flex-1 [&>[data-slot=scroll-area-viewport]]:max-h-[calc(80vh-12rem)]">
            <!--
                `pl-[3px]` is the focus ring, not a margin. Every ring in `@note/ui` is 3px and
                **outset**, so a field whose left edge is the scroller's left edge loses that
                side of it — and a ring round on three sides and flat on the fourth reads as
                the *input* being cut off, which is how this was reported. `pr-1` was already
                doing the same job on the other side, for the scrollbar.
            -->
            <div class="flex flex-col gap-4 pr-1 pl-[3px]">
                <slot />
            </div>
        </ScrollArea>
    </form>
</template>
