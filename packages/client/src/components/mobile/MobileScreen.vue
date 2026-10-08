<script setup lang="ts">
import TabCountButton from "@/components/mobile/TabCountButton.vue";
import { pluginOverlays } from "@/state/mobile";
import { ScrollArea } from "@note/ui/scroll-area";

/**
 * One full screen of the phone's shell, over the page: a header with a title and the screen's own
 * actions, then the body.
 *
 * The body scrolls in a `ScrollArea`, as everything in the shell does; its viewport is a native
 * scroller, so the fling and the rubber band are the browser's. `scroll` off is for a body that
 * brings its own scroller, like the tree's virtual list.
 *
 * `tabs` puts the tab count in the corner. Only the tab list itself asks for it, drawn filled as the
 * way back to the page: the count is about the tabs that are open, and on the tree, the notifications
 * or the workspaces it was a button about something else sitting in their header.
 *
 * It stops above the bottom bar (`--mobile-bar`), which stays on every screen — and is lifted over it
 * while a plugin's sheet is open on it (`pluginOverlays`), as the page is.
 */
const props = withDefaults(defineProps<{ title: string; scroll?: boolean; tabs?: boolean; testid?: string }>(), {
    scroll: true,
    tabs: false
});
</script>

<template>
    <section
        class="absolute inset-x-0 top-0 bottom-(--mobile-bar) flex flex-col bg-background"
        :class="pluginOverlays > 0 ? 'z-30' : 'z-10'"
        :aria-label="title"
        :data-testid="props.testid"
    >
        <header class="flex h-(--mobile-head) shrink-0 items-center gap-1 pr-1 pl-2">
            <slot name="leading" />
            <h1 class="min-w-0 flex-1 truncate px-2 text-lg font-semibold tracking-tight select-none">
                <slot name="title">{{ title }}</slot>
            </h1>
            <slot name="actions" />
            <TabCountButton v-if="props.tabs" />
        </header>
        <ScrollArea v-if="props.scroll" class="min-h-0 flex-1">
            <slot />
        </ScrollArea>
        <div v-else class="flex min-h-0 flex-1 flex-col overflow-hidden">
            <slot />
        </div>
    </section>
</template>
