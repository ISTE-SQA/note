<script setup lang="ts">
import AgentPanel from "@/components/agent/AgentPanel.vue";
import LayoutRoot from "@/components/layout/LayoutRoot.vue";
import PanelResizer from "@/components/layout/PanelResizer.vue";
import SideRail from "@/components/rail/SideRail.vue";
import SettingsDialog from "@/components/settings/SettingsDialog.vue";
import ContainerTree from "@/components/sidebar/ContainerTree.vue";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { connection } from "@/lib/connection";
import { activeGroup, ensureViewGroupsLoaded, openInLayout } from "@/state/layout";
import { ensurePluginsLoaded } from "@/state/plugins";
import {
    agentCollapseAt,
    agentMaxWidth,
    agentPanelRequested,
    agentPanelWidth,
    resizeAgentPanel,
    resizeSidebar,
    sidebarCollapseAt,
    sidebarMaxWidth,
    sidebarVisible,
    sidebarWidth,
    toggleAgentPanel,
    toggleSidebar
} from "@/state/shell";
import { Sparkles } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { findTab, leaves } from "@/lib/layout-tree";

/**
 * The shell (Note.md §6): the side rail, the hierarchical sidebar, and the pane layout in the middle.
 *
 * There is no title bar. Everything one used to hold has a better home — the theme is a preference
 * and lives in settings, search and the account are rail buttons next to the other global doors, and
 * the connection light belongs to the account tile that stands for the session. What was left was a
 * row of chrome spending vertical space to say the product's own name back to the person using it.
 */
const route = useRoute();
const router = useRouter();

onMounted(() => {
    void connection.connect();
    // Started here rather than in `main.ts`: the registry endpoint needs a session, and the shell is
    // the first place we are certain there is one.
    void ensurePluginsLoaded();
    void openDeepLink();
});

onBeforeUnmount(() => {
    connection.close();
});

/**
 * The other direction: the address bar follows the focused tab, so a reload lands where you left off
 * and a copied URL is the thing you were looking at. `replace`, not `push` — switching tabs is not
 * navigation, and a back button that walked back through every tab you touched would be useless.
 */
const activeContainerId = computed(() => {
    const layout = activeGroup.value?.layout;
    if (!layout) {
        return undefined;
    }
    const pane = leaves(layout).find((node) => node.id === layout.activeNodeId) ?? leaves(layout)[0];
    const tabId = pane?.activeTabId;
    return tabId ? findTab(layout, tabId)?.tab.containerId : undefined;
});

watch(activeContainerId, (containerId) => {
    if (containerId && route.params.id !== containerId) {
        void router.replace({ name: "container", params: { id: containerId } });
    } else if (!containerId && route.name === "container") {
        void router.replace({ name: "shell" });
    }
});

/**
 * `/c/:id` — a link to a container, pasted into a chat window or restored by a reload. It opens as a
 * permanent tab rather than a preview: somebody followed a link to it deliberately, and a preview tab
 * is what a glance in the sidebar produces.
 */
async function openDeepLink(): Promise<void> {
    const id = typeof route.params.id === "string" ? route.params.id : undefined;
    if (!id || id === activeContainerId.value) {
        // Already in front of us — which is the usual case, because the watcher below *writes* this
        // URL whenever the focused tab changes. Without this the shell would answer its own address
        // update by re-opening the tab as a permanent one, and every preview tab would promote itself
        // a frame after it appeared.
        return;
    }
    await ensureViewGroupsLoaded();
    openInLayout(id, { preview: false });
}

watch(() => route.params.id, openDeepLink);
</script>

<template>
    <!--
        `overflow-hidden` is load-bearing. The shell is exactly the viewport and every scroller inside
        it is a `ScrollArea` of its own, so anything that reaches the document has escaped: a window
        narrower than the rail plus the sidebar plus the agent panel — all three of which refuse to
        shrink, and should — used to hand the *page* a horizontal scrollbar, which moves the whole
        shell sideways and leaves the rail somewhere off screen. Clipping here means a cramped window
        squeezes the panes (which do shrink) and never slides the furniture around.
    -->
    <div class="flex h-full overflow-hidden bg-background text-foreground">
        <SideRail />

        <div class="flex min-h-0 min-w-0 flex-1">
            <!-- Toggled from the rail's mark, from Mod+B (§6.1) and from the divider beside it.
                 `v-if` rather than a width transition: the tree is a live subscription, and a hidden
                 sidebar should not keep reacting to changes nobody can see. -->
            <aside
                v-if="sidebarVisible"
                class="flex shrink-0 flex-col"
                :style="{ width: `${sidebarWidth}px` }"
                data-testid="shell-sidebar"
            >
                <ContainerTree />
            </aside>

            <!-- The sidebar's right border, and the handle that resizes it. Rendered whether or not
                 the sidebar is open, because dragging it back out is how a closed one comes back. -->
            <PanelResizer
                side="left"
                :width="sidebarVisible ? sidebarWidth : 0"
                :max="sidebarMaxWidth"
                :collapse-at="sidebarCollapseAt"
                label="Resize the sidebar"
                testid="sidebar-resizer"
                @resize="resizeSidebar"
                @toggle="toggleSidebar"
            />

            <!--
                The panes, and the agent's button floating over their bottom right corner.

                It used to be a tile in the rail, which put the door to a conversation as far from the
                conversation as the window allows — top left, in a column of unrelated global things,
                while the panel it opens arrives on the right. Floating in the corner it is beside what
                it summons, and it stays put while the panel is open: it is still a door, and doors
                close (§6.1). It floats over the panes rather than over the panel, so an open
                conversation is never behind it.
            -->
            <div class="relative flex min-h-0 min-w-0 flex-1">
                <LayoutRoot class="min-h-0 min-w-0 flex-1" />

                <Tooltip>
                    <TooltipTrigger as-child>
                        <button
                            type="button"
                            class="absolute right-4 bottom-4 flex size-11 items-center justify-center rounded-xl bg-brand text-brand-foreground shadow-[0_10px_28px_-6px_rgb(0_0_0/0.45),0_4px_10px_-3px_rgb(0_0_0/0.35)] transition-transform duration-200 hover:scale-105 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-none active:scale-95 motion-reduce:transition-none"
                            aria-label="Agent"
                            :aria-pressed="agentPanelRequested"
                            data-testid="shell-agent-button"
                            @click="toggleAgentPanel"
                        >
                            <Sparkles class="size-5" />
                        </button>
                    </TooltipTrigger>
                    <TooltipContent side="left">
                        {{ agentPanelRequested ? "Close the agent" : "Agent — double-tap Shift" }}
                    </TooltipContent>
                </Tooltip>
            </div>

            <!-- The agent (§6.1): a split pane beside the tabs rather than a floating window, because
                 it is used *while* looking at something and a thing that covers the work is a thing
                 people close. Same divider as the sidebar's, mirrored. -->
            <PanelResizer
                side="right"
                :width="agentPanelRequested ? agentPanelWidth : 0"
                :max="agentMaxWidth"
                :collapse-at="agentCollapseAt"
                label="Resize the agent panel"
                testid="agent-resizer"
                @resize="resizeAgentPanel"
                @toggle="toggleAgentPanel"
            />

            <div
                v-if="agentPanelRequested"
                class="flex shrink-0 flex-col"
                :style="{ width: `${agentPanelWidth}px` }"
                data-testid="shell-agent"
            >
                <AgentPanel />
            </div>
        </div>

        <SettingsDialog />
    </div>
</template>
