<script setup lang="ts">
import TabCountButton from "@/components/mobile/TabCountButton.vue";
import { cn } from "@note/ui/lib/utils";

/**
 * One full screen of the phone's shell, over the page: a header with a title, the screen's own
 * actions and the tab count in the corner every screen keeps, then the body.
 *
 * The body scrolls natively rather than through `ScrollArea`: on a touch screen the overlay scrollbar
 * is nothing to grab, and native scrolling is what gives the fling and the rubber band. `scroll` off
 * is for a body that brings its own scroller, like the tree's virtual list.
 *
 * It stops above the bottom bar (`--mobile-bar`), which stays on every screen.
 */
const props = withDefaults(defineProps<{ title: string; scroll?: boolean; testid?: string }>(), { scroll: true });
</script>

<template>
    <section
        class="absolute inset-x-0 top-0 bottom-(--mobile-bar) z-10 flex flex-col bg-background"
        :aria-label="title"
        :data-testid="props.testid"
    >
        <header class="flex h-(--mobile-head) shrink-0 items-center gap-1 pr-1 pl-2">
            <slot name="leading" />
            <h1 class="min-w-0 flex-1 truncate px-2 text-lg font-semibold tracking-tight select-none">
                <slot name="title">{{ title }}</slot>
            </h1>
            <slot name="actions" />
            <TabCountButton />
        </header>
        <div
            :class="
                cn(
                    'min-h-0 flex-1',
                    props.scroll ? 'overflow-y-auto overscroll-contain' : 'flex flex-col overflow-hidden'
                )
            "
        >
            <slot />
        </div>
    </section>
</template>
