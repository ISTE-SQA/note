<script setup lang="ts">
import DraftChat from "@/components/agent/DraftChat.vue";
import TabStrip from "@/components/layout/TabStrip.vue";
import ContainerHost from "@/components/plugin/ContainerHost.vue";
import { containerDragType, draggingId } from "@/components/sidebar/state";
import StartPage from "@/components/start/StartPage.vue";
import {
    activePaneId,
    draggingTabId,
    focusPane,
    layoutTabDragType,
    moveTab,
    openInLayout,
    openInSplit,
    splitWithTab
} from "@/state/layout";
import type { LayoutNode } from "@note/protocol";
import { computed, ref, watch } from "vue";

/**
 * One pane: a tab strip, and the containers its tabs name (Note.md §6.3).
 *
 * Three things beyond "render the active tab" happen here. The pane takes focus from a click anywhere
 * inside it — including inside a plugin's shadow root, which is why the handler is on the capture
 * phase — because focus is what decides where the next container opens. The pane body is a drop
 * target for both flavours the shell drags: a **tab** from any strip, and a **row** from the
 * hierarchical sidebar. And the tabs it has shown recently stay mounted, which is the subject of the
 * comment on {@link liveTabs}.
 */
const props = defineProps<{ pane: LayoutNode }>();

const focused = computed(() => activePaneId.value === props.pane.id);

/**
 * How many container instances one pane keeps alive at once.
 *
 * Unmounting a tab when you switch away from it is cheap for the shell and expensive for the person
 * using it: the plugin is torn down and rebuilt, which drops its selection, its undo history, its
 * scroll position and its CRDT subscription, so coming back to a document costs a round trip and
 * loses where you were. Keeping every tab alive forever is the other extreme — twenty open tabs would
 * be twenty live editors, each with a socket subscription of its own.
 *
 * Six is a guess, and deliberately a small one: it covers the alternating pair or trio that real work
 * consists of, and a tab pushed out of the window still reopens correctly, just slowly. Adjust with
 * evidence rather than taste.
 */
const liveInstanceLimit = 6;

/** Tab ids by how recently this pane showed them, most recent first. */
const recent = ref<string[]>([]);

watch(
    () => props.pane.activeTabId,
    (id) => {
        if (id) {
            recent.value = [id, ...recent.value.filter((candidate) => candidate !== id)];
        }
    },
    { immediate: true }
);

/** The tabs whose instances are mounted: the most recently shown, and always the active one. */
const liveTabs = computed(() => {
    const open = new Set(props.pane.tabs.map((tab) => tab.id));
    const keep = new Set(recent.value.filter((id) => open.has(id)).slice(0, liveInstanceLimit));
    if (props.pane.activeTabId) {
        keep.add(props.pane.activeTabId);
    }
    return props.pane.tabs.filter((tab) => keep.has(tab.id));
});

type DropZone = "left" | "right" | "up" | "down" | "center";

const zone = ref<DropZone | undefined>(undefined);

/** What a drag is carrying, if it is something this pane knows how to accept. */
function payloadOf(event: DragEvent): { kind: "tab" | "container"; id: string } | undefined {
    const types = event.dataTransfer?.types ?? [];
    // The ids come from the two shell-wide refs rather than from `dataTransfer`, because `getData`
    // returns nothing during `dragover` — only the flavour is readable there, and the drop needs to
    // have decided its zone long before it can read a payload.
    if (draggingTabId.value !== undefined || types.includes(layoutTabDragType)) {
        return draggingTabId.value ? { kind: "tab", id: draggingTabId.value } : undefined;
    }
    if (draggingId.value !== undefined || types.includes(containerDragType)) {
        return draggingId.value ? { kind: "container", id: draggingId.value } : undefined;
    }
    return undefined;
}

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
    const payload = payloadOf(event);
    if (!payload) {
        return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
        // A row dropped here opens a view of a container; it does not move the container in the tree,
        // and `copy` is what says so to the pointer. `ContainerRow` allows both effects for exactly
        // this reason — a target whose `dropEffect` is outside `effectAllowed` is silently refused.
        event.dataTransfer.dropEffect = payload.kind === "container" ? "copy" : "move";
    }
    zone.value = zoneFor(event);
}

function onDragLeave(): void {
    zone.value = undefined;
}

function onDrop(event: DragEvent): void {
    const payload = payloadOf(event);
    const target = zone.value;
    zone.value = undefined;
    draggingTabId.value = undefined;
    if (!payload || !target) {
        return;
    }
    event.preventDefault();
    // Stopped here so the sidebar's own drop handling — which would *move* the container in the tree —
    // never also sees a drop that landed in a pane.
    event.stopPropagation();

    if (payload.kind === "container") {
        if (target === "center") {
            openInLayout(payload.id, { paneId: props.pane.id, preview: false });
        } else {
            openInSplit(props.pane.id, target, payload.id);
        }
        return;
    }
    if (target !== "center") {
        splitWithTab(props.pane.id, target, payload.id);
    } else if (!props.pane.tabs.some((tab) => tab.id === payload.id)) {
        moveTab(payload.id, props.pane.id, props.pane.tabs.length);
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
        <!-- No tabs, no strip. A bar carrying nothing but a "+" over a page that is itself the offer
             to open something is furniture describing its own emptiness; the start page below is the
             whole of what a group with nothing in it has to say. -->
        <TabStrip v-if="pane.tabs.length > 0" :pane="pane" :focused="focused" />

        <div class="relative min-h-0 flex-1" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
            <!--
                A `full` container view owns its own viewport, including its scrolling: it is inside a
                shadow root and the shell cannot lay out what it cannot see.

                Inactive tabs are hidden with `visibility`, not `v-if` and not `display: none`. All
                three hide the pixels; only this one keeps the element's *layout box*, and a box is
                what holds a scroll offset and what CodeMirror measured itself against. Hiding by
                display would reset both, so returning to a tab would land at the top of the document
                and the editor would have to re-measure on the way in.

                `inert` on the hidden ones keeps them out of the tab order and away from the caret,
                which is the part that `visibility: hidden` alone does not buy.
            -->
            <div
                v-for="tab in liveTabs"
                :key="tab.id"
                class="absolute inset-0"
                :class="tab.id === pane.activeTabId ? '' : 'invisible'"
                :inert="tab.id !== pane.activeTabId"
                :aria-hidden="tab.id === pane.activeTabId ? undefined : 'true'"
                data-testid="layout-instance"
                :data-tab-id="tab.id"
                :data-kind="tab.kind === 'chat' ? 'chat' : undefined"
                :data-visible="tab.id === pane.activeTabId || undefined"
            >
                <ContainerHost
                    v-if="tab.containerId !== null"
                    class="h-full"
                    :container-id="tab.containerId"
                    mode="full"
                />
                <!-- The agent, before its first message: a tab with no container behind it yet, which
                     the first thing said in it creates (§8.1). -->
                <DraftChat
                    v-else-if="tab.kind === 'chat'"
                    :tab-id="tab.id"
                    :active="focused && tab.id === pane.activeTabId"
                />
                <StartPage v-else :pane-id="pane.id" :tab-id="tab.id" :autofocus="focused" />
            </div>

            <!--
                An empty pane is the start page too, without a tab of its own: a view group whose last
                tab has just closed, or a brand new one, should be the same offer as pressing the new
                tab button rather than a sentence about the sidebar. It is also what makes this pane a
                drop target when nothing is open — the handlers above are on the body, and before this
                there was no body to drop on.
            -->
            <StartPage v-if="pane.tabs.length === 0" class="absolute inset-0" :pane-id="pane.id" :autofocus="focused" />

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
