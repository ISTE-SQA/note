<script setup lang="ts">
import TabStrip from "@/components/layout/TabStrip.vue";
import ContainerHost from "@/components/plugin/ContainerHost.vue";
import { activePaneId, draggingTabId, focusPane, layoutTabDragType, moveTab, splitWithTab } from "@/state/layout";
import type { LayoutNode } from "@note/protocol";
import { computed, ref } from "vue";

/**
 * One pane: a tab strip, and the container the active tab names (Note.md §6.3).
 *
 * Two things beyond "render the active tab" happen here. The pane takes focus from a click anywhere
 * inside it — including inside a plugin's shadow root, which is why the handler is on the capture
 * phase — because focus is what decides where the next container opens. And the pane body is a drop
 * target: a tab dropped on its middle joins this pane, one dropped near an edge splits it, which is
 * the only way to make a new pane with a pointer.
 */
const props = defineProps<{ pane: LayoutNode }>();

const focused = computed(() => activePaneId.value === props.pane.id);
const activeTab = computed(() => props.pane.tabs.find((tab) => tab.id === props.pane.activeTabId));

type DropZone = "left" | "right" | "up" | "down" | "center";

const zone = ref<DropZone | undefined>(undefined);

/**
 * The nearest edge, if the pointer is within a quarter of it — nearest rather than "which quarter am
 * I in", so that the corners belong to something instead of to two things at once.
 */
function zoneFor(event: DragEvent): DropZone {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const x = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.5;
    const y = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5;
    const edges: { zone: DropZone; distance: number }[] = [
        { zone: "left", distance: x },
        { zone: "right", distance: 1 - x },
        { zone: "up", distance: y },
        { zone: "down", distance: 1 - y }
    ];
    const nearest = edges.reduce((best, edge) => (edge.distance < best.distance ? edge : best));
    return nearest.distance < 0.25 ? nearest.zone : "center";
}

function onDragOver(event: DragEvent): void {
    if (draggingTabId.value === undefined && !(event.dataTransfer?.types.includes(layoutTabDragType) ?? false)) {
        return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
    }
    zone.value = zoneFor(event);
}

function onDragLeave(): void {
    zone.value = undefined;
}

function onDrop(event: DragEvent): void {
    const tabId = draggingTabId.value ?? event.dataTransfer?.getData(layoutTabDragType);
    const target = zone.value;
    zone.value = undefined;
    draggingTabId.value = undefined;
    if (!tabId || !target) {
        return;
    }
    event.preventDefault();
    if (target !== "center") {
        splitWithTab(props.pane.id, target, tabId);
    } else if (!props.pane.tabs.some((tab) => tab.id === tabId)) {
        moveTab(tabId, props.pane.id, props.pane.tabs.length);
    }
}

/** Where the dropped tab would end up, drawn over the body. */
const zoneClass = computed(() => {
    switch (zone.value) {
        case "left":
            return "inset-y-0 left-0 w-1/2";
        case "right":
            return "inset-y-0 right-0 w-1/2";
        case "up":
            return "inset-x-0 top-0 h-1/2";
        case "down":
            return "inset-x-0 bottom-0 h-1/2";
        default:
            return "inset-0";
    }
});
</script>

<template>
    <div
        class="flex h-full min-h-0 flex-col bg-background"
        data-testid="layout-pane"
        :data-pane-id="pane.id"
        :data-focused="focused || undefined"
        @pointerdown.capture="focusPane(pane.id)"
        @focusin="focusPane(pane.id)"
    >
        <TabStrip :pane="pane" :focused="focused" />

        <div class="relative min-h-0 flex-1" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
            <!-- A `full` container view owns its own viewport, including its scrolling: it is inside a
                 shadow root and the shell cannot lay out what it cannot see. Keying on the tab gives
                 every tab its own host, so activating one can never reuse a plugin instance that is
                 still holding another tab's state. -->
            <ContainerHost
                v-if="activeTab"
                :key="activeTab.id"
                class="h-full"
                :container-id="activeTab.containerId"
                mode="full"
            />
            <div v-else class="flex h-full items-center justify-center p-10">
                <p class="max-w-prose text-center text-sm text-muted-foreground">Pick a container in the sidebar.</p>
            </div>

            <div
                v-if="zone"
                class="pointer-events-none absolute rounded-sm border border-primary/50 bg-primary/15"
                :class="zoneClass"
                data-testid="layout-drop-zone"
                :data-zone="zone"
            />
        </div>
    </div>
</template>
