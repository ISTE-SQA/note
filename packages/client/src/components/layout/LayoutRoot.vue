<script setup lang="ts">
import LayoutNode from "@/components/layout/LayoutNode.vue";
import StartPage from "@/components/start/StartPage.vue";
import WindowDragStrip from "@/components/layout/WindowDragStrip.vue";
import { Skeleton } from "@note/ui/skeleton";
import { rootOf } from "@/lib/layout-tree";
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
</script>

<template>
    <div class="flex min-h-0 flex-1 flex-col bg-background" data-testid="layout-root">
        <!--
            Keyed by the group: switching layouts must build new panes and new container hosts rather
            than re-point the ones on screen at different containers.

            Rendered whether or not the group has any tabs. An empty group used to be answered here,
            with a sentence in the middle of the window, and that sentence was not a pane: it had no
            tab strip, and nothing dragged out of the sidebar could be dropped on it, so the one state
            in which "drag a container into the editor" is the obvious next move was the one state
            where it did nothing. The pane is always the pane; what it shows when it is empty is the
            start page (`EditorPane`).
        -->
        <LayoutNode
            v-if="activeLayout && root"
            :key="activeGroupId"
            class="min-h-0 flex-1"
            :layout="activeLayout"
            :node="root"
        />

        <template v-else>
            <!-- Neither state below is a pane, so neither has a tab strip for the desktop app's
                 window to be dragged by. -->
            <WindowDragStrip />

            <div v-if="!layoutReady" class="flex flex-1 flex-col gap-3 p-6">
                <Skeleton class="h-6 w-48" />
                <Skeleton class="h-4 w-full max-w-prose" />
                <Skeleton class="h-4 w-full max-w-sm" />
            </div>

            <!--
                No workspace at all: the rail's `+`, which is a place (§6.1). There are no empty
                workspaces, so this is the one state that used to need one — and it is the same start
                page a pane shows when it has nothing open, without a pane or a tab strip around it.
                Opening anything from here is what creates the workspace it lands in.
            -->
            <!-- The same `start-page` test id as any other: it is the same page. `data-new-workspace`
                 is what says there is no workspace behind this one. -->
            <StartPage v-else class="min-h-0 flex-1" autofocus data-new-workspace />
        </template>
    </div>
</template>
