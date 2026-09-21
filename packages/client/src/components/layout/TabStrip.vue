<script setup lang="ts">
import DropLine from "@/components/DropLine.vue";
import {
    activeDrag,
    beginDrag,
    cancelSpring,
    dropIndicator,
    endDrag,
    isContainerDrag,
    leftElement,
    springLoaded
} from "@/state/drag";
import { ScrollArea, ScrollBar } from "@note/ui/scroll-area";
import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuSeparator,
    ContextMenuTrigger
} from "@note/ui/context-menu";
import { containerIcon, ensureIcons, resolveIcon } from "@/components/sidebar/icons";
import { logger } from "@/lib/logger";
import { containersById, ensureContainer } from "@/state/containers";
import { isProjectedType } from "@note/protocol";
import {
    activateTab,
    closeAllTabs,
    closeOtherTabs,
    closeTab,
    draggingTabId,
    moveTab,
    openBlankTab,
    openInLayout,
    promoteTab
} from "@/state/layout";
import { scrollSideways } from "@/lib/wheel";
import { besideControls, controlsInset, isDesktop } from "@/lib/window-controls";
import { topRightLeaf } from "@/lib/layout-tree";
import { activeLayout } from "@/state/layout";
import { Tooltip, TooltipContent, TooltipTrigger } from "@note/ui/tooltip";
import type { LayoutNode, LayoutTab } from "@note/protocol";
import { pluginViewLabel } from "@/state/plugin-views";
import { openSharing } from "@/state/sharing";
import { canGoBack, canGoForward, nextVisit, previousVisit, topViewStep } from "@/state/tab-history";
import { goBack, goForward } from "@/state/layout";
import { ArrowLeft, ArrowRight, Compass, CopyX, ListX, Plus, Share2, X } from "@lucide/vue";
import { computed, watch } from "vue";

/**
 * The `gap-1` between two tabs in the strip below, which the insertion line has to be centred on:
 * "before this tab" and "after the one to its left" are one place. See `DropLine`.
 */
const TAB_GAP = 4;

/** The strip's two arrows: the `+` button's look, and quiet when there is nowhere to go that way. */
const HISTORY_BUTTON =
    "flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors " +
    "enabled:hover:bg-accent enabled:hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring " +
    "focus-visible:outline-none disabled:opacity-40";

/**
 * One pane's tab strip (Note.md §6.3).
 *
 * The behaviours worth naming, all of them VS Code's:
 *
 * - A **preview tab** is italic. Double-clicking it — or dragging it anywhere — makes it permanent.
 * - Middle-click closes, because that is what people's hands already do.
 * - Right-click offers the same three closes every editor has: this one, the others, all of them.
 * - A tab can be dragged within its strip to reorder, onto another pane's strip to move, and onto the
 *   edge of a pane's body to split (that half is in `EditorPane.vue`, which owns the body).
 *
 * The drag idiom is the sidebar's, deliberately: a custom MIME flavour so nothing else mistakes the
 * drag for its own, plus a shared ref, because `dataTransfer.getData` reads as empty during
 * `dragover` and the drop indicator has to be drawn before the drop.
 */
const props = defineProps<{ pane: LayoutNode; focused: boolean }>();

ensureIcons();

/** Which tab the pointer is on, and which side of it the tab would land. */
const dropTarget = dropIndicator<{ tabId: string; after: boolean } | undefined>(undefined);
/** Set while the pointer is past the last tab, where a drop appends. */
const dropAtEnd = dropIndicator(false);

const tabs = computed(() => props.pane.tabs);

/**
 * The desktop app's window buttons (ADR 0002).
 *
 * They are drawn by the platform over the top corner of the window, and the pane in that corner is
 * this one when {@link topRightLeaf} says so. Two things follow, and neither exists in a browser,
 * where the inset is zero and `isDesktop` is false:
 *
 * - The strip pads itself by their width, so a tab is never drawn underneath a button.
 * - The strip is the window's **drag handle**. Everything that does something — the tabs, the
 *   scroller, the `+` — opts back out, which is not tidiness: `app-region: drag` swallows the events
 *   an HTML5 drag needs, and a tab that cannot be dragged out of its strip would be a worse trade
 *   than the title bar this is replacing.
 *
 * The empty run of the strip is the part with nothing to opt out, and it is also a **drop target**:
 * dropping a container on a strip opens it there. Those two facts contradicted each other on the
 * desktop and the drop lost silently — the region swallows `dragover` as readily as it swallows a
 * press, so the handler below was never reached and the one place with room to aim at was the one
 * place that refused. The region is therefore given up for as long as something is being carried:
 * nobody moves a window mid-drag, and it costs the gesture nothing to have it back on `dragend`.
 */
/**
 * Whether something is being carried across the window right now — a container from the tree, a tab
 * from another strip. While it is, this strip stops being the window's drag handle so that it can be
 * dropped on. See the note above.
 */
const carryingSomething = computed(() => activeDrag.value !== undefined || draggingTabId.value !== undefined);

const holdsControls = computed(() => {
    const layout = activeLayout.value;
    return isDesktop.value && layout !== undefined && topRightLeaf(layout)?.id === props.pane.id;
});

/**
 * The window's buttons on whichever side they are, and the shell's own beside them — the downloads
 * button (ADR 0194), which is always at the right edge, left of the controls where those are there too.
 */
const controlsPadding = computed(() => {
    if (!holdsControls.value) {
        return undefined;
    }
    const { side, width } = controlsInset.value;
    const left = side === "left" ? width : 0;
    const right = (side === "right" ? width : 0) + besideControls.value;
    return {
        ...(left > 0 && { paddingLeft: `${left}px` }),
        ...(right > 0 && { paddingRight: `${right}px` })
    };
});

// --- titles -----------------------------------------------------------------------------------

/**
 * A layout is restored before the sidebar has listed anything, so most tabs name a container the
 * cache has never seen. Asked for once each: a container that cannot be read is not going to start
 * being readable because the strip re-rendered.
 */
const requested = new Set<string>();

watch(
    tabs,
    (current) => {
        for (const tab of current) {
            const id = tab.containerId;
            if (id === null || containersById.has(id) || requested.has(id)) {
                continue;
            }
            requested.add(id);
            void ensureContainer(id).catch((error) => {
                logger.warn("could not load the container behind a tab", id, error);
            });
        }
    },
    { immediate: true, deep: true }
);

/**
 * An empty tab has no container to be named after, and is named after what it is instead.
 *
 * A tab holding a plugin's own view is named by that plugin (ADR 0052) — the agent's empty tab says
 * "New chat" because the chat plugin says so, not because this file knows what a chat is.
 */
function titleOf(tab: LayoutTab): string {
    if (tab.containerId === null) {
        return pluginViewLabel(tab.kind)?.title ?? "New tab";
    }
    return containersById.get(tab.containerId)?.title || "Untitled";
}

function iconOf(tab: LayoutTab) {
    if (tab.containerId === null) {
        // A compass for the start page, which is a place to set off from rather than a document. A
        // plugin's own tab wears whatever that plugin asked for — the agent's, the same spark as the
        // button that opened it.
        const label = pluginViewLabel(tab.kind);
        return label?.icon ? resolveIcon(label.icon) : Compass;
    }
    const container = containersById.get(tab.containerId);
    // Through `containerIcon`, so a tab wears the same glyph as the row that opened it — including a
    // type's own drawing and this user's override for the type, neither of which a bare `icon` has.
    return container ? containerIcon(container) : resolveIcon(null);
}

/**
 * **Back and forward**, for the tab in front (`state/tab-history.ts`).
 *
 * Drawn only once the tab has somewhere to go — a link followed in it, or a view that has stepped
 * inside itself — because a pair of disabled arrows at the head of every strip in every pane is
 * furniture: most tabs are opened and read and closed, and never go anywhere. Once there is a history
 * both arrows stay, so the strip does not shift under the pointer between two presses of back.
 */
const activeTab = computed(() => props.pane.activeTabId ?? undefined);
const mayGoBack = computed(() => canGoBack(activeTab.value));
const mayGoForward = computed(() => canGoForward(activeTab.value));
const hasHistory = computed(() => mayGoBack.value || mayGoForward.value);

/** Where back leads, in words: the view's own step first, which is also what back takes first. */
const backLabel = computed(() => {
    const tabId = activeTab.value;
    const step = tabId ? topViewStep(tabId) : undefined;
    if (step) {
        return `Back to ${step.label}`;
    }
    const visit = tabId ? previousVisit(tabId) : undefined;
    return visit ? `Back to ${containersById.get(visit.containerId)?.title || "the previous page"}` : "Back";
});

const forwardLabel = computed(() => {
    const visit = activeTab.value ? nextVisit(activeTab.value) : undefined;
    return visit ? `Forward to ${containersById.get(visit.containerId)?.title || "the next page"}` : "Forward";
});

/**
 * The new tab button. It opens this pane's start page — the same page an empty pane shows — rather
 * than a blank, because "new tab" is a question ("what now?") and the start page is the answer to it.
 */
function newTab(): void {
    void openBlankTab("start", { paneId: props.pane.id });
}

// --- interaction ------------------------------------------------------------------------------

function onMiddleClick(event: MouseEvent, tab: LayoutTab): void {
    if (event.button === 1) {
        event.preventDefault();
        closeTab(props.pane.id, tab.id);
    }
}

/**
 * A wheel anywhere over the strip runs the tabs along it (see {@link scrollSideways}).
 *
 * On the whole strip rather than on the scroller, because the strip is one row to the hand holding
 * the mouse: the run past the last tab and the `+` beside it are not places where scrolling should
 * suddenly stop working. The viewport is looked up per event instead of held in a ref, since it
 * belongs to `ScrollArea` — CLI-owned, and not ours to add a ref to.
 */
/**
 * Whether this tab is something a share can be about.
 *
 * A section and a code block are not: their text is a range of the document above them, so a grant
 * on one would let somebody through to a page they still may not read (`projectedContainerTypes`).
 * The sidebar row hides the item for the same reason, and the platform refuses the write.
 */
function mayShare(containerId: string): boolean {
    return !isProjectedType(containersById.get(containerId)?.type);
}

function onWheel(event: WheelEvent): void {
    const viewport = (event.currentTarget as HTMLElement).querySelector<HTMLElement>(
        "[data-slot=scroll-area-viewport]"
    );
    if (viewport) {
        scrollSideways(viewport, event);
    }
}

// --- drag and drop ----------------------------------------------------------------------------

function onDragStart(event: DragEvent, tab: LayoutTab): void {
    // A tab drags as the container it is showing (ADR 0012), which is what lets it be dropped into a
    // document as an embed or onto the file tree as a link — not only carried between panes. The tab
    // id rides along so that a drop on a strip can move *this* tab rather than opening a second one.
    draggingTabId.value = tab.id;
    beginDrag(event, { origin: "tab", containerId: tab.containerId, tabId: tab.id }, titleOf(tab));
}

function onDragEnd(): void {
    draggingTabId.value = undefined;
    endDrag();
    clearIndicator();
}

function clearIndicator(): void {
    dropTarget.value = undefined;
    dropAtEnd.value = false;
    cancelSpring();
}

/**
 * The strip is one target, and moving between the tabs inside it is not leaving it. Without the check
 * every step across the strip took the insertion line down and put it back up a frame later.
 */
function onDragLeaveStrip(event: DragEvent): void {
    if (leftElement(event)) {
        clearIndicator();
    }
}

/**
 * What the drag is carrying, if the strip takes it: a tab from any strip, which *moves*, or anything
 * else naming a container, which opens here as a tab of its own.
 *
 * The payload comes from the shell-wide ref rather than from `dataTransfer`, whose `getData` reads as
 * empty during `dragover` — the flavour is all that is legible there, and the indicator has to be
 * drawn long before the drop.
 */
function payloadOf(event: DragEvent): { kind: "tab" | "container"; id: string } | undefined {
    if (!isContainerDrag(event)) {
        return undefined;
    }
    const drag = activeDrag.value;
    if (drag?.origin === "tab" && drag.tabId) {
        return { kind: "tab", id: drag.tabId };
    }
    // Everything else needs a container to open. A tab with nothing behind it — the start page, the
    // agent before its first message — has already been answered above.
    return drag?.containerId ? { kind: "container", id: drag.containerId } : undefined;
}

function onDragOverTab(event: DragEvent, tab: LayoutTab): void {
    const payload = payloadOf(event);
    if (!payload) {
        return;
    }
    // Without preventDefault the browser treats the strip as a non-target and never fires `drop`.
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = effectFor(payload);
    }
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    dropAtEnd.value = false;
    dropTarget.value = { tabId: tab.id, after: rect.width > 0 && event.clientX - rect.left > rect.width / 2 };

    /*
     * Resting on a tab brings it forward, so a drop can land *inside* what it shows.
     *
     * A tab strip is a row of doors to places that are not on screen, and dragging something into one
     * of them — a container into a document, a room into a chat — otherwise means dropping what you
     * are holding, clicking the tab, and picking it up again. It is the same rule as the sidebar's
     * rows and the rail's groups: hovering is not a click, so it takes a beat.
     */
    if (tab.id !== props.pane.activeTabId) {
        springLoaded(`tab:${tab.id}`, () => activateTab(props.pane.id, tab.id));
    }
}

/** The empty run after the last tab: a drop there appends, which is also the whole-strip fallback. */
function onDragOverStrip(event: DragEvent): void {
    const payload = payloadOf(event);
    if (!payload) {
        return;
    }
    // The run past the last tab is not a tab: nothing there springs open.
    cancelSpring();
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = effectFor(payload);
    }
    dropTarget.value = undefined;
    dropAtEnd.value = true;
}

/**
 * Which side of a tab the insertion line goes on, if it belongs to this tab at all. A drop anywhere
 * past the last tab appends, and the line for it is drawn against that tab rather than out in the
 * empty run where the pointer actually is.
 */
function lineFor(tab: LayoutTab): "start" | "end" | undefined {
    if (dropTarget.value?.tabId === tab.id) {
        return dropTarget.value.after ? "end" : "start";
    }
    if (dropAtEnd.value && tab.id === tabs.value[tabs.value.length - 1]?.id) {
        return "end";
    }
    return undefined;
}

/**
 * A tab moves; a sidebar row is *copied* into a tab — the container stays where it is in the tree.
 * A drop target whose `dropEffect` is outside the drag's `effectAllowed` is refused silently, which
 * is why this has to agree with what `ContainerRow` and `TabStrip` allow when the drag starts.
 */
function effectFor(payload: { kind: "tab" | "container" }): "move" | "copy" {
    return payload.kind === "container" ? "copy" : "move";
}

/**
 * `moveTab` counts the target's tabs with the dragged one already removed, so the index is computed
 * the same way — otherwise dragging a tab one place to the right inside its own strip moves it two.
 */
function indexForDrop(): number {
    const dragged = draggingTabId.value;
    const remaining = tabs.value.filter((tab) => tab.id !== dragged);
    const target = dropTarget.value;
    if (!target) {
        return remaining.length;
    }
    const index = remaining.findIndex((tab) => tab.id === target.tabId);
    return index < 0 ? remaining.length : index + (target.after ? 1 : 0);
}

function onDrop(event: DragEvent): void {
    const payload = payloadOf(event);
    if (!payload) {
        clearIndicator();
        return;
    }
    event.preventDefault();
    // The pane below is a drop target too, and a row dropped on the strip must not also open in
    // whatever the pane decided its zone was.
    event.stopPropagation();
    const index = indexForDrop();
    clearIndicator();
    endDrag();
    if (payload.kind === "container") {
        // Permanent, not a preview: dropping something on a strip is asking for it to stay, and the
        // place it was dropped is the place it goes.
        openInLayout(payload.id, { paneId: props.pane.id, preview: false, index });
        return;
    }
    draggingTabId.value = undefined;
    moveTab(payload.id, props.pane.id, index);
}
</script>

<template>
    <div
        class="flex h-10 shrink-0 items-center border-b"
        :class="isDesktop && (carryingSomething ? 'app-no-drag' : 'app-drag')"
        :style="controlsPadding"
        data-testid="layout-tab-strip"
        :data-pane-id="pane.id"
        :data-focused="focused || undefined"
        :data-window-controls="holdsControls || undefined"
        @dragenter="onDragOverStrip"
        @dragover="onDragOverStrip"
        @dragleave="onDragLeaveStrip"
        @drop="onDrop"
        @wheel="onWheel"
    >
        <div v-if="hasHistory" class="app-no-drag ml-1.5 flex shrink-0 items-center" data-testid="layout-history">
            <Tooltip>
                <TooltipTrigger as-child>
                    <button
                        type="button"
                        :class="HISTORY_BUTTON"
                        :disabled="!mayGoBack"
                        :aria-label="backLabel"
                        data-testid="layout-back"
                        @click="goBack(activeTab)"
                    >
                        <ArrowLeft class="size-4" />
                    </button>
                </TooltipTrigger>
                <TooltipContent>{{ backLabel }}</TooltipContent>
            </Tooltip>
            <Tooltip>
                <TooltipTrigger as-child>
                    <button
                        type="button"
                        :class="HISTORY_BUTTON"
                        :disabled="!mayGoForward"
                        :aria-label="forwardLabel"
                        data-testid="layout-forward"
                        @click="goForward(activeTab)"
                    >
                        <ArrowRight class="size-4" />
                    </button>
                </TooltipTrigger>
                <TooltipContent>{{ forwardLabel }}</TooltipContent>
            </Tooltip>
        </div>

        <!-- No `flex-1`: as a flex item the scroller is as wide as the tabs and no wider, so the `+`
             follows the last tab while there is room, and is pushed to the pane's edge — with the
             scrolling stopping short of it — only once there are more tabs than fit. -->
        <ScrollArea class="app-no-drag min-w-0">
            <!-- Tabs are pills in a row, not panels wedged into a bar: the pane below already has an
                 edge of its own, and a second set of dividers above it only makes the window busier.
                 `w-max` so the strip scrolls rather than squeezing the tabs, `min-w-full` so the run
                 past the last tab still stretches across the pane and can be dropped on. Nothing else
                 lives in the row, so scrolling ends where the tabs do. -->
            <div class="flex w-max min-w-full items-center gap-1 p-1.5">
                <!-- The menu wraps the tab rather than the strip: what "others" and "all" are counted
                     against is a pane's tabs, and which tab was right-clicked is the whole of what the
                     first two entries mean. `ContextMenu` renders no element of its own, so this is
                     still a flex row of tabs. -->
                <ContextMenu v-for="tab in tabs" :key="tab.id">
                    <ContextMenuTrigger as-child>
                        <div
                            class="group relative flex h-7 max-w-52 min-w-0 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-transparent py-1 pr-1 pl-2 text-sm select-none"
                            :class="[
                                tab.id === pane.activeTabId
                                    ? focused
                                        ? 'bg-accent text-accent-foreground'
                                        : 'bg-accent/50 text-muted-foreground'
                                    : 'text-foreground hover:bg-accent/75',
                                draggingTabId === tab.id && 'opacity-50'
                            ]"
                            data-testid="layout-tab"
                            :data-tab-id="tab.id"
                            :data-container-id="tab.containerId"
                            :data-active="tab.id === pane.activeTabId || undefined"
                            :data-preview="tab.preview || undefined"
                            draggable="true"
                            @click="activateTab(pane.id, tab.id)"
                            @dblclick="promoteTab(tab.id)"
                            @mousedown="onMiddleClick($event, tab)"
                            @dragstart="onDragStart($event, tab)"
                            @dragend="onDragEnd"
                            @dragenter.stop="onDragOverTab($event, tab)"
                            @dragover.stop="onDragOverTab($event, tab)"
                            @drop.stop="onDrop"
                        >
                            <DropLine v-if="lineFor(tab)" orientation="vertical" :side="lineFor(tab)!" :gap="TAB_GAP" />

                            <component :is="iconOf(tab)" class="size-4 shrink-0" />
                            <span class="truncate" :class="tab.preview && 'italic'">{{ titleOf(tab) }}</span>
                            <button
                                type="button"
                                class="ml-1 flex size-4 shrink-0 items-center justify-center rounded-sm opacity-0 hover:bg-accent-foreground/10 focus-visible:opacity-100 group-hover:opacity-100"
                                :class="tab.id === pane.activeTabId && 'opacity-100'"
                                :aria-label="`Close ${titleOf(tab)}`"
                                data-testid="layout-tab-close"
                                :data-tab-id="tab.id"
                                @click.stop="closeTab(pane.id, tab.id)"
                                @mousedown.stop
                                @dblclick.stop
                            >
                                <X class="size-3.5" />
                            </button>
                        </div>
                    </ContextMenuTrigger>

                    <ContextMenuContent class="w-48">
                        <!--
                            Sharing is asked for wherever a container is named (§3.5), and a tab names
                            one as plainly as a row does — a person reading something is exactly who
                            wants to know who else can. Absent on a tab with nothing behind it: the
                            start page and a blank tab are not containers and there is nothing to
                            share.
                        -->
                        <template v-if="tab.containerId && mayShare(tab.containerId)">
                            <ContextMenuItem @select="openSharing(tab.containerId!)">
                                <Share2 class="size-4 text-muted-foreground" />
                                Sharing…
                            </ContextMenuItem>
                            <ContextMenuSeparator />
                        </template>
                        <ContextMenuItem @select="closeTab(pane.id, tab.id)">
                            <X class="size-4 text-muted-foreground" />
                            Close
                        </ContextMenuItem>
                        <ContextMenuItem :disabled="tabs.length < 2" @select="closeOtherTabs(pane.id, tab.id)">
                            <CopyX class="size-4 text-muted-foreground" />
                            Close others
                        </ContextMenuItem>
                        <ContextMenuItem @select="closeAllTabs(pane.id)">
                            <ListX class="size-4 text-muted-foreground" />
                            Close all
                        </ContextMenuItem>
                    </ContextMenuContent>
                </ContextMenu>
            </div>
            <ScrollBar orientation="horizontal" />
        </ScrollArea>

        <!-- The `+` is not a tab and does not scroll with them: it sits outside the scroller, so the
             tabs run out where it begins rather than passing behind it. -->
        <Tooltip>
            <TooltipTrigger as-child>
                <button
                    type="button"
                    class="app-no-drag mr-1.5 flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    aria-label="New tab"
                    data-testid="layout-tab-new"
                    @click="newTab"
                >
                    <Plus class="size-4" />
                </button>
            </TooltipTrigger>
            <TooltipContent>New tab</TooltipContent>
        </Tooltip>
    </div>
</template>
