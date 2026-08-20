<script setup lang="ts">
import CornerDock from "@/components/CornerDock.vue";
import LayoutRoot from "@/components/layout/LayoutRoot.vue";
import PanelResizer from "@/components/layout/PanelResizer.vue";
import SideRail from "@/components/rail/SideRail.vue";
import SettingsDialog from "@/components/settings/SettingsDialog.vue";
import ContainerTree from "@/components/sidebar/ContainerTree.vue";
import { Tooltip, TooltipContent, TooltipTrigger } from "@note/ui/tooltip";
import { connection } from "@/lib/connection";
import { openContainer } from "@/components/search/navigate";
import { activeGroup, agentVisible, ensureViewGroupsLoaded } from "@/state/layout";
import { ensurePluginsLoaded } from "@/state/plugins";
import { clearanceAbove, observeLayout, remeasureReserved, reservedBoxes } from "@/state/reserved";
import { agentBlank, openAgent } from "@/state/agent";
import {
    paneAreaWidth,
    resizeSidebar,
    sidebarCollapseAt,
    sidebarMaxWidth,
    sidebarVisible,
    sidebarWidth,
    toggleSidebar
} from "@/state/shell";
import { Sparkles } from "@lucide/vue";
import { useElementSize } from "@vueuse/core";
import { computed, onBeforeUnmount, onMounted, useTemplateRef, watch, watchEffect } from "vue";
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
 *
 * Through the shell's one door (`openContainer`) rather than straight into the layout, because every
 * question about *whether* a container can be opened is answered there: a link is followed to its
 * target, a structural container is revealed in the tree instead of opening an empty pane, and one
 * that has been deleted — which the server still answers with, because deletion is soft — is refused
 * rather than turned into a tab that fails on the first write.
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
    await openContainer(id);
}

watch(() => route.params.id, openDeepLink);

/**
 * How much room the panes have, published for whoever has to decide whether another one fits — which
 * is the agent, deciding between a column of its own and a tab in the pane that is already there.
 * Measured rather than derived from the window: the rail is a fixed strip but the sidebar is dragged.
 */
const paneArea = useTemplateRef<HTMLElement>("paneArea");
const { width, height } = useElementSize(paneArea);
watchEffect(() => (paneAreaWidth.value = Math.round(width.value)));

/**
 * Where the agent's button sits, given what the panes have reserved (ADR 0016).
 *
 * It wants the bottom right corner. A container that has drawn something there — a composer, a canvas's
 * help button — says so with `ctx.ui.reserve`, and the button climbs above it rather than sitting on
 * top of a control nobody can then click. Recomputed from the boxes, which are measured; the transition
 * on `bottom` is what turns "it is somewhere else now" into a movement the eye can follow.
 *
 * `gap` is what it keeps once it has climbed, and it is deliberately larger than `inset`: resting in
 * the corner the button has a window edge below it, but sitting above a composer it has *content*
 * below it, and the same distance that reads as a margin against the frame reads as touching against
 * a box.
 */
const AGENT_BUTTON = { width: 44, height: 44, inset: 16, gap: 20 };

const agentBottom = computed(() => {
    const element = paneArea.value;
    // `width`/`height` are read so this recomputes when the pane area changes shape, not only when a
    // reservation does.
    void width.value;
    void height.value;
    if (!element) {
        return AGENT_BUTTON.inset;
    }
    const box = element.getBoundingClientRect();
    return clearanceAbove(
        { top: box.top, right: box.right, bottom: box.bottom, left: box.left },
        reservedBoxes.value,
        AGENT_BUTTON
    );
});

let stopLayoutWatch: (() => void) | undefined;
onMounted(() => {
    if (paneArea.value) {
        stopLayoutWatch = observeLayout(paneArea.value);
    }
});
onBeforeUnmount(() => stopLayoutWatch?.());

/**
 * Switching tabs moves nothing and resizes nothing — a hidden tab keeps its layout box (see
 * `EditorPane`) — so no observer fires, and the button would still be avoiding the composer of a chat
 * that is no longer on screen. The layout itself is the signal.
 */
watch(
    () => [activeGroup.value?.id, JSON.stringify(activeGroup.value?.layout ?? null)],
    () => remeasureReserved()
);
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
                conversation as the window allows — top left, in a column of unrelated global things.
                Floating in the corner it is beside what it summons. What it summons is a **column**
                (§8.1, §6.3): a pane of its own at the right-hand edge of the layout, full height and
                beside everything that is open, because a question about what you are reading should
                not cover up what you are reading. It is still an ordinary tab in an ordinary pane —
                movable, splittable, closable like any other — and in a window too narrow to hold both
                it is a tab in the pane that is already there, which is `state/agent.ts`'s decision.

                The button hides only while the agent is on screen **and empty** — a blank draft, the
                one state where it would lead where you already are. Over a finished conversation it
                stays, and means the next thing there is to want: a new chat, the way it would give
                you one from any other tab. Double-tap Shift is the same door.
            -->
            <!--
                The button floats over the panes, so whatever a plugin has drawn in the bottom right
                corner is underneath it — a control nobody can click, and the first one was the chat
                composer's Send. A plugin says which of its elements must stay clear (`ctx.ui.reserve`,
                ADR 0016) and the button climbs above them. Plugins used to pad themselves by a
                variable the shell set instead, which made every one of them pay for a button they
                cannot see, in a corner they might not have been using.
            -->
            <div ref="paneArea" class="relative flex min-h-0 min-w-0 flex-1">
                <LayoutRoot class="min-h-0 min-w-0 flex-1" />

                <Tooltip v-if="!agentBlank">
                    <TooltipTrigger as-child>
                        <button
                            type="button"
                            class="absolute right-4 flex size-11 items-center justify-center rounded-xl bg-brand text-brand-foreground shadow-[0_10px_28px_-6px_rgb(0_0_0/0.45),0_4px_10px_-3px_rgb(0_0_0/0.35)] transition-[bottom,transform] duration-200 ease-out hover:scale-105 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-none active:scale-95 motion-reduce:transition-none"
                            :style="{ bottom: `${agentBottom}px` }"
                            :aria-label="agentVisible ? 'New chat' : 'Agent'"
                            data-testid="shell-agent-button"
                            @click="openAgent"
                        >
                            <Sparkles class="size-5" />
                        </button>
                    </TooltipTrigger>
                    <TooltipContent side="left">
                        {{ agentVisible ? "New chat" : "Agent" }} — double-tap Shift
                    </TooltipContent>
                </Tooltip>

                <!--
                    And the same corner, for plugins (ADR 0052). Above the agent's button while that
                    is drawn, in its place when it is not — one column, whoever asked for a place in
                    it.
                -->
                <CornerDock :bottom="agentBlank ? agentBottom : agentBottom + 56" />
            </div>
        </div>

        <SettingsDialog />
    </div>
</template>
