<script setup lang="ts">
import PluginViewHost from "@/components/plugin/PluginViewHost.vue";
import TabStrip from "@/components/layout/TabStrip.vue";
import WindowDragStrip from "@/components/layout/WindowDragStrip.vue";
import ContainerHost from "@/components/plugin/ContainerHost.vue";
import ContainerSearchPanel from "@/components/search/ContainerSearchPanel.vue";
import PanelResizer from "@/components/layout/PanelResizer.vue";
import {
    peekContainerSearchPanel,
    resizeContainerSearch,
    searchPanelCollapseAt,
    searchPanelMaxWidth,
    searchPanelWidth
} from "@/state/container-search";
import { activeDrag, dragPayload, endDrag, isContainerDrag } from "@/state/drag";
import { minPaneSize } from "@/lib/layout-tree";
import { acceptsEmbeds } from "@/state/plugins";
import { pluginViewAcceptsEmbeds } from "@/state/plugin-views";
import { containersById } from "@/state/containers";
import { place, placeInside } from "@/state/placement";
import { isStructural } from "@/state/container-types";
import { reservedBoxes } from "@/state/reserved";
import StartPage from "@/components/start/StartPage.vue";
import {
    activePaneId,
    draggingTabId,
    focusPane,
    goBack,
    moveTab,
    openInLayout,
    openInSplit,
    splitWithTab
} from "@/state/layout";
import { tabViewKey } from "@/state/view-state";
import { compact } from "@/state/compact";
import type { LayoutNode } from "@note/protocol";
import { computed, ref, useTemplateRef, watch } from "vue";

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
const props = defineProps<{
    pane: LayoutNode;
    /**
     * Without its tab strip: the phone's page (`MobilePage`), where one tab fills the screen and the
     * tabs are a list behind a button rather than a row above the content.
     */
    bare?: boolean;
}>();

const focused = computed(() => activePaneId.value === props.pane.id);

/**
 * Whether this tab has its search panel open (ADR 0059).
 *
 * `peek`, never `containerSearchPanel`: asking would *create* a panel for every live tab in every
 * pane, which is a controller and a watcher each, for a question whose answer is almost always no.
 * The registry is reactive in the map itself, so a tab that gains one still re-renders here.
 */
function searchOpen(tabId: string): boolean {
    return peekContainerSearchPanel(tabViewKey(tabId))?.open.value === true;
}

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

/** The pane's body — everything below the tab strip, which is where the tab instances live. */
const body = useTemplateRef<HTMLElement>("body");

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

/**
 * The focus does not go inert with the tab it is in.
 *
 * A tab switched away from is hidden, `inert` and `aria-hidden` (see the template), and none of that
 * moves a caret that is already inside it — so clicking a control that opens a *new* tab left the
 * focus on the control, inside a subtree that had just been declared hidden from assistive technology.
 * Chrome says so out loud ("Blocked aria-hidden on an element because its descendant retained focus"),
 * and it is a real complaint rather than a pedantic one: a screen reader is being told to ignore the
 * one element it is meant to be reading. An embed's caption is how it shows up, because opening from
 * inside a container is the ordinary way to leave a tab from a control rather than from the tab strip.
 *
 * Blurring rather than moving the focus somewhere: what should have it next belongs to whatever is
 * arriving — the start page takes its search box, an editor its document — and the pane has no opinion
 * worth imposing over those.
 *
 * `flush: "pre"` is the whole of the timing: this has to run before the render that sets the
 * attributes, not after it.
 */
watch(
    () => props.pane.activeTabId,
    (_active, previous) => {
        if (!previous) {
            return;
        }
        const leaving = body.value?.querySelector(
            `[data-testid=layout-instance][data-tab-id="${CSS.escape(previous)}"]`
        );
        // `document.activeElement` stops at a shadow host, and every container view is inside one, so
        // the host is what `contains` sees and the element to blur is further down. Both halves matter:
        // the test would miss nothing, and blurring the host alone leaves the caret where it was.
        if (leaving?.contains(document.activeElement)) {
            deepestActive()?.blur();
        }
    },
    { flush: "pre" }
);

/**
 * A mouse's back button, over this pane, takes the step back the view in front offered
 * (`state/tab-history.ts`). Only when there is one: otherwise the press is left to the browser.
 */
function onBackButton(event: MouseEvent): void {
    if (event.button === 3 && goBack(props.pane.activeTabId ?? undefined)) {
        event.preventDefault();
    }
}

/** The focused element for real, through however many shadow roots stand between it and the document. */
function deepestActive(): HTMLElement | null {
    let node: Element | null = document.activeElement;
    while (node?.shadowRoot?.activeElement) {
        node = node.shadowRoot.activeElement;
    }
    return node instanceof HTMLElement ? node : null;
}

/** The tabs whose instances are mounted: the most recently shown, and always the active one. */
const liveTabs = computed(() => {
    const open = new Set(props.pane.tabs.map((tab) => tab.id));
    const keep = new Set(recent.value.filter((id) => open.has(id)).slice(0, liveInstanceLimit));
    if (props.pane.activeTabId) {
        keep.add(props.pane.activeTabId);
    }
    return props.pane.tabs.filter((tab) => keep.has(tab.id));
});

/**
 * What the pointer is over. The two that are not directions are both "this pane takes it", and they
 * differ in one thing only: **`center` may be handed on to what is open here** — a document takes a
 * container dropped in its middle as an embed — while `pane` is the pane's own and stops here.
 *
 * `pane` is what an edge becomes when the pane is too small to divide. The gesture still has to land
 * somewhere, and "open it here" is the answer that reads as an answer; letting it fall through to the
 * document would turn a drop aimed at the border of a sliver into an embed in the middle of a page.
 */
type DropZone = "left" | "right" | "up" | "down" | "center" | "pane";

const zone = ref<DropZone | undefined>(undefined);

/**
 * Whether what is on screen here takes a dropped container as an **embed** — a document does.
 *
 * It changes what the body's *middle* is for. Over a document the middle belongs to the document: the
 * drop falls through to its editor and lands as an embed at the point it was dropped, and only a
 * border strip splits the pane. Over anything else there is nothing underneath to take it, so the
 * whole body is the pane's and a drop in the middle opens a tab.
 */
const embedding = computed(() => {
    const active = props.pane.tabs.find((tab) => tab.id === props.pane.activeTabId);
    if (!active) {
        return false;
    }
    // A tab holding a plugin's own view has no container to ask about, and still may want the middle:
    // the agent before its first message takes a dropped container as the same reference it would in
    // a conversation that has already started. The plugin says so (ADR 0052).
    if (active.containerId === null) {
        return pluginViewAcceptsEmbeds(active.kind);
    }
    const container = containersById.get(active.containerId);
    const type = container?.linkTo ? containersById.get(container.linkTo)?.type : container?.type;
    return acceptsEmbeds(type);
});

/**
 * How much of the body is the split zone.
 *
 * A quarter of the pane per edge when the pane owns the whole body — generous, because there is
 * nothing else the middle could be for. A narrow strip when something underneath wants the middle:
 * enough to aim at, little enough that dropping "into the document" is the easy gesture and splitting
 * the window is the deliberate one.
 */
const splitBand = computed(() => (embedding.value ? 0.08 : 0.25));

/**
 * The container a drop in the middle would be **filed in**, when what is open here is a place.
 *
 * A directory opens as a listing of what is inside it (§7.3), and the one gesture a listing of a
 * place has to accept is somebody putting something in it. Without this the middle of that pane did
 * what the middle of any other pane does — opened the dragged container as a tab — so the obvious
 * way to file something, dragging it onto the folder you are looking at, was the one place in the
 * product where it did nothing.
 *
 * **Structural, not `directory`.** A wiki category and a calendar's month are listings of a place
 * too, and what they will actually hold is decided by the containment rules a moment later
 * (`placeInside`), not by naming a type here.
 *
 * Resolved through a link, because a tab may hold one and what is drawn is what it points at.
 */
const filing = computed<string | undefined>(() => {
    const active = props.pane.tabs.find((tab) => tab.id === props.pane.activeTabId);
    if (!active?.containerId) {
        return undefined;
    }
    const held = containersById.get(active.containerId);
    const subject = held?.linkTo ? containersById.get(held.linkTo) : held;
    return subject && isStructural(subject.type) ? subject.id : undefined;
});

/**
 * What dropping this payload in the middle of this pane would file, or nothing.
 *
 * `origin` is passed rather than read, because the drop reads it from `dataTransfer` after the
 * shell's own ref has been cleared, and the two answers have to be the same one.
 */
function fileHere(
    payload: { kind: "tab" | "container"; id: string },
    target: DropZone | undefined,
    origin: string | undefined
): { parentId: string; link: boolean } | undefined {
    // A **tab** dragged into a pane is a tab being moved, which is what the strip and the body have
    // always done with one; only a row or a block is something being filed (ADR 0012).
    if (payload.kind !== "container" || (target !== "center" && target !== "pane")) {
        return undefined;
    }
    const parentId = filing.value;
    return parentId ? placeInside(parentId, payload.id, origin !== "tree") : undefined;
}

/**
 * What a drag is carrying, if it is something this pane knows how to accept.
 *
 * The payload comes from the shell-wide ref rather than from `dataTransfer`, because `getData`
 * returns nothing during `dragover` — only the flavour is readable there, and the pane has to have
 * decided its zone long before it can read a payload.
 */
function payloadOf(event: DragEvent): { kind: "tab" | "container"; id: string } | undefined {
    if (!isContainerDrag(event)) {
        return undefined;
    }
    const drag = activeDrag.value;
    if (drag?.origin === "tab" && drag.tabId) {
        return { kind: "tab", id: drag.tabId };
    }
    return drag?.containerId ? { kind: "container", id: drag.containerId } : undefined;
}

/** The container this pane is showing, following a link to what it points at. */
const shownContainerId = computed(() => {
    const active = props.pane.tabs.find((tab) => tab.id === props.pane.activeTabId);
    const id = active?.containerId;
    return id ? (containersById.get(id)?.linkTo ?? id) : undefined;
});

/**
 * Whether a split on this side would put the dragged thing back beside where it came from.
 *
 * Only the **left** edge, and only when this pane is already showing what is being dragged. Dropping
 * a section of the open document on the left border means "open it beside this, on the side I just
 * dragged it away from", which reads as a misfire rather than an instruction (ADR 0012). The edge is
 * not refused — it falls through to what the middle of the pane would have done — because a gesture
 * that lands nowhere is worse than one that lands somewhere reasonable.
 */
function wouldSplitBackwards(zone: DropZone): boolean {
    if (zone !== "left") {
        return false;
    }
    const drag = activeDrag.value;
    const from = drag?.block?.documentId ?? drag?.containerId;
    return from !== undefined && from === shownContainerId.value;
}

/**
 * The nearest edge, if the pointer is within a quarter of it — nearest rather than "which quarter am
 * I in", so that the corners belong to something instead of to two things at once.
 *
 * An edge is only a split zone while there is a pane's worth of room either side of the division it
 * would make. Halving a pane that is already short leaves two strips of tab bar with nothing under
 * them, and nothing in the window says how to get back out of that: the divider between them is
 * hidden under two strips, and the panes are too small to drop anything on. So the offer stops being
 * made a division earlier than the point where it stops being useful.
 */
function zoneFor(event: DragEvent): DropZone {
    if (overReserved(event)) {
        return "center";
    }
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
    if (nearest.distance >= splitBand.value) {
        return "center";
    }
    const across = nearest.zone === "left" || nearest.zone === "right" ? rect.width : rect.height;
    return across >= minPaneSize * 2 ? nearest.zone : "pane";
}

/**
 * Whether the pointer is over a box the plugin drew and asked the shell to keep clear (ADR 0016).
 *
 * A message box sits at the bottom of its pane and the border strip is a fraction of the pane's
 * height, so in any tall pane the composer was *inside* the strip: dragging a document onto the box
 * to attach it split the window instead — in the one place in a chat where the gesture is
 * unambiguous. A reservation already means "this belongs to what is rendering here", which is why the
 * agent's button does not land on top of a Send button; the strip is the same kind of shell chrome
 * over the same kind of box, and steps aside for the same reason.
 *
 * The reservation is the box and not the bar around it (ADR 0017), so the margins either side of a
 * capped composer are border still, and a pane can be split by aiming at them.
 */
function overReserved(event: DragEvent): boolean {
    return reservedBoxes.value.some(
        (box) =>
            event.clientX >= box.left &&
            event.clientX <= box.right &&
            event.clientY >= box.top &&
            event.clientY <= box.bottom
    );
}

/**
 * This one and the drop below run on the **capture** phase, before whatever is underneath sees the
 * event.
 *
 * That is the whole mechanism behind "one drop, one outcome". A document's editor accepts a container
 * drop as an embed, and it is a descendant of this body, so a drop on the edge of a pane showing one
 * used to split the window *and* insert an embed. Here the pane decides first: an edge is its own and
 * the event stops, a middle over something that embeds is not its at all and is let through
 * untouched.
 */
function onDragOver(event: DragEvent): void {
    const payload = payloadOf(event);
    if (!payload) {
        return;
    }
    const zoned = zoneFor(event);
    const target = wouldSplitBackwards(zoned) ? "center" : zoned;
    // The middle of a document belongs to the document, whatever the drag started as (ADR 0012) — a
    // tab dropped there is an embed, not a tab moved into this pane. Moving and splitting have their
    // own targets: the strip, and the border. The exception is a drag carrying no container at all —
    // a start page, the agent before its first message — which has nothing to embed and so is still
    // the pane's to take.
    if (target === "center" && embedding.value && activeDrag.value?.containerId) {
        // The document's own drop handling takes it from here.
        zone.value = undefined;
        return;
    }
    claim(event, target, payload);
}

/**
 * The middle again, on the way back up, for the part of a view that did **not** want it.
 *
 * A view answers "do you take the middle?" once, for the whole of itself, and no view is drop target
 * all over: a chat has a list of rooms beside the conversation, a thread with no reply open has
 * nothing for a container to go into. Stepping back over those left the gesture landing nowhere —
 * no frame, no tab, nothing — which reads as the drag being broken rather than as the pointer being
 * a centimetre out.
 *
 * `defaultPrevented` is the answer to "did anything underneath take it", and it is readable here
 * because this runs after the event has been through them. The pane takes what they left, and takes
 * it as its own middle: a tab opens. Nothing runs twice — a spot that accepted the drag never
 * reaches this handler with `defaultPrevented` unset, and `onDragOver` above has already cleared the
 * zone this move, so the frame follows the pointer between the two kinds of place.
 */
function onDragOverBubble(event: DragEvent): void {
    if (event.defaultPrevented) {
        return;
    }
    const payload = payloadOf(event);
    if (payload) {
        claim(event, "pane", payload);
    }
}

/** This pane takes the drag: the frame is drawn, and `onDrop` will act on `zone`. */
function claim(event: DragEvent, target: DropZone, payload: { kind: "tab" | "container"; id: string }): void {
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
        // A row dropped here opens a view of a container; it does not move the container in the tree,
        // and `copy` is what says so to the pointer. `ContainerRow` allows both effects for exactly
        // this reason — a target whose `dropEffect` is outside `effectAllowed` is silently refused.
        // Over a listing of a place it *is* a move — or a link, which reads as `copy` in the sidebar
        // and reads as `copy` here for the same reason.
        const filed = fileHere(payload, target, activeDrag.value?.origin);
        event.dataTransfer.dropEffect =
            payload.kind === "tab" ? "move" : filed ? (filed.link ? "copy" : "move") : "copy";
    }
    zone.value = target;
}

function onDragLeave(): void {
    zone.value = undefined;
}

/** The same reading as {@link payloadOf}, for a payload read off `dataTransfer` at drop time. */
function paneDrop(drag: ReturnType<typeof dragPayload>): { kind: "tab" | "container"; id: string } | undefined {
    if (drag?.origin === "tab" && drag.tabId) {
        return { kind: "tab", id: drag.tabId };
    }
    return drag?.containerId ? { kind: "container", id: drag.containerId } : undefined;
}

function onDrop(event: DragEvent): void {
    const payload = payloadOf(event) ?? paneDrop(dragPayload(event));
    // Read before `endDrag` clears the shell's ref, and preferring it to `dataTransfer` for the same
    // reason `payloadOf` does: a drag that started here is described by the ref, one from another
    // window only by the event.
    const origin = activeDrag.value?.origin ?? dragPayload(event)?.origin;
    const target = zone.value;
    zone.value = undefined;
    draggingTabId.value = undefined;
    endDrag();
    if (!payload || !target) {
        return;
    }
    event.preventDefault();
    // Stopped here so neither the container underneath nor the sidebar — which would *move* the
    // container in the tree — also acts on a drop this pane has just dealt with.
    event.stopPropagation();

    const dividing = target !== "center" && target !== "pane";
    if (payload.kind === "container") {
        if (dividing) {
            openInSplit(props.pane.id, target, payload.id);
            return;
        }
        const filed = fileHere(payload, target, origin);
        if (filed) {
            void place(filed, payload.id);
            return;
        }
        // Nothing here will hold it — a document's pane, or a folder that refuses this type. Opening
        // it is the answer that reads as an answer, and it is what the middle of a pane has always
        // meant.
        openInLayout(payload.id, { paneId: props.pane.id, preview: false });
        return;
    }
    if (dividing) {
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
/**
 * What a tab is showing, for the DOM and for a test to find it by: the *view* half of a plugin view's
 * kind, and nothing at all for the shell's own start page.
 *
 * The stored kind is `"<pluginId>:<viewId>"` (ADR 0052), and the plugin id is not what anybody looking
 * at the page means — `data-kind="chat"` is, and it is what it said before any of this.
 */
function viewIdOf(kind: string): string | undefined {
    return kind === "start" ? undefined : (kind.split(":").pop() ?? kind);
}
</script>

<template>
    <div
        class="flex h-full min-h-0 flex-col bg-background"
        data-testid="layout-pane"
        :data-pane-id="pane.id"
        :data-focused="focused || undefined"
        @pointerdown.capture="focusPane(pane.id)"
        @focusin="focusPane(pane.id)"
        @mouseup="onBackButton"
    >
        <!-- No tabs, no strip. A bar carrying nothing but a "+" over a page that is itself the offer
             to open something is furniture describing its own emptiness; the start page below is the
             whole of what a group with nothing in it has to say. -->
        <TabStrip v-if="pane.tabs.length > 0 && !bare" :pane="pane" :focused="focused" />

        <!-- Except in the desktop app, where the strip is also how the window is moved. -->
        <WindowDragStrip v-else-if="!bare" :pane-id="pane.id" />

        <div
            ref="body"
            class="relative min-h-0 flex-1"
            @dragover.capture="onDragOver"
            @dragover="onDragOverBubble"
            @dragleave="onDragLeave"
            @drop.capture="onDrop"
        >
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

                And `opacity-0` alongside it, because `visibility` is *inherited* and a descendant may
                therefore argue with it: Excalidraw sets `visibility: visible` on its own bottom bar
                (`.zen-mode-visibility`), so a drawing left in a background tab went on drawing its
                zoom and undo island over whatever tab was in front. Opacity is the one a descendant
                cannot undo, which is what makes it the right instrument for hiding somebody else's UI.
            -->
            <div
                v-for="tab in liveTabs"
                :key="tab.id"
                class="absolute inset-0 flex"
                :class="tab.id === pane.activeTabId ? '' : 'invisible opacity-0'"
                :inert="tab.id !== pane.activeTabId"
                :aria-hidden="tab.id === pane.activeTabId ? undefined : 'true'"
                data-testid="layout-instance"
                :data-tab-id="tab.id"
                :data-kind="viewIdOf(tab.kind)"
                :data-visible="tab.id === pane.activeTabId || undefined"
            >
                <!--
                    The tab's id is what its view state is keyed by (`state/view-state.ts`), and that is
                    the point of passing it: this component is rebuilt whenever the shape of the layout
                    tree changes around it — a split puts a node where a leaf was — while the tab it is
                    drawing has not changed at all.
                -->
                <ContainerHost
                    v-if="tab.containerId !== null"
                    class="h-full min-w-0 flex-1"
                    :container-id="tab.containerId"
                    mode="full"
                    :view-key="tabViewKey(tab.id)"
                />
                <!--
                    A view a plugin draws, with no container behind it (ADR 0052). The agent is the
                    case that needed it: the tab is opened and the first thing said in it creates the
                    conversation (§8.1), so between those two moments there is nothing to name.
                -->
                <PluginViewHost
                    v-else-if="tab.kind !== 'start'"
                    class="h-full min-w-0 flex-1"
                    :kind="tab.kind"
                    :tab-id="tab.id"
                    :active="focused && tab.id === pane.activeTabId"
                />
                <StartPage v-else class="min-w-0 flex-1" :pane-id="pane.id" :tab-id="tab.id" :autofocus="focused" />

                <!--
                    Ctrl+F, as a panel beside what is open rather than a bar floating over it
                    (ADR 0059). It is inside the tab's own element, so it is hidden and made `inert`
                    with the tab, and a tab switched away from comes back to the search it had.

                    Rendered only while it is open, unlike the shell's two panels: those live at the
                    edges of the window, where a divider is furniture, and this one would put a strip
                    down the side of every container that had never been searched.

                    Not on a phone, where there is no room beside anything: `MobileSearchDialog` draws
                    the same panel over the whole screen.
                -->
                <template v-if="tab.containerId !== null && searchOpen(tab.id) && !compact">
                    <PanelResizer
                        side="right"
                        :width="searchPanelWidth"
                        :max="searchPanelMaxWidth"
                        :collapse-at="searchPanelCollapseAt"
                        label="Resize the search panel"
                        testid="container-search-resizer"
                        @resize="(width: number) => resizeContainerSearch(tabViewKey(tab.id), width)"
                        @toggle="() => resizeContainerSearch(tabViewKey(tab.id), 0)"
                    />
                    <ContainerSearchPanel :view-key="tabViewKey(tab.id)" :container-id="tab.containerId" />
                </template>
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
