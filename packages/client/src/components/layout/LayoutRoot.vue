<script setup lang="ts">
import LayoutNode from "@/components/layout/LayoutNode.vue";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { rootOf, tabCount } from "@/lib/layout-tree";
import { activeGroupId, activeLayout, ensureViewGroupsLoaded, layoutReady } from "@/state/layout";
import { computed, onMounted } from "vue";

/**
 * The body of the shell: the active view group's pane tree, or the empty state (Note.md §6.1, §6.3).
 *
 * Self-contained on purpose — it takes no props and is mounted once by `ShellView`. Which group is
 * active is a property of the user's session, not of the component tree, so passing it down would
 * only mean every consumer of the store had to agree with whoever mounted this.
 */
onMounted(() => {
    void ensureViewGroupsLoaded();
});

const root = computed(() => (activeLayout.value ? rootOf(activeLayout.value) : undefined));
const hasTabs = computed(() => (activeLayout.value ? tabCount(activeLayout.value) > 0 : false));
</script>

<template>
    <div class="flex min-h-0 flex-1 flex-col bg-background" data-testid="layout-root">
        <!-- Keyed by the group: switching layouts must build new panes and new container hosts rather
             than re-point the ones on screen at different containers. -->
        <LayoutNode
            v-if="activeLayout && root && hasTabs"
            :key="activeGroupId"
            class="min-h-0 flex-1"
            :layout="activeLayout"
            :node="root"
        />

        <div v-else-if="!layoutReady" class="flex flex-1 flex-col gap-3 p-6">
            <Skeleton class="h-6 w-48" />
            <Skeleton class="h-4 w-full max-w-prose" />
            <Skeleton class="h-4 w-full max-w-sm" />
        </div>

        <ScrollArea v-else class="min-h-0 flex-1">
            <div class="flex h-full items-center justify-center p-10">
                <p class="max-w-prose text-center text-sm text-muted-foreground">Pick a container in the sidebar.</p>
            </div>
        </ScrollArea>
    </div>
</template>
