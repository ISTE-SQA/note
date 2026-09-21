<script setup lang="ts">
import TabCountButton from "@/components/mobile/TabCountButton.vue";
import WorkspaceTile from "@/components/mobile/WorkspaceTile.vue";
import { ensureIcons } from "@/components/sidebar/icons";
import { activeGroup, closeOtherTabs, closeTab } from "@/state/layout";
import { barsHidden, flatTabs, frontPane, frontTab, showScreen, stepTab } from "@/state/mobile";
import { openSharing } from "@/state/sharing";
import { openStartPage } from "@/state/start";
import { loadTabContainers, tabTitle } from "@/state/tab-label";
import { Button } from "@note/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger
} from "@note/ui/dropdown-menu";
import { cn } from "@note/ui/lib/utils";
import { CopyX, Ellipsis, Plus, Share2, X } from "@lucide/vue";
import { computed, ref, watch } from "vue";

/**
 * The page's header: the workspace, the tab in front, the tab count and the tab's menu.
 *
 * The tile is the workspace and opens the workspace screen, as the middle of the bottom bar does. The
 * title is the tab, with the workspace's name under it. A sideways swipe across the title steps to the
 * next or previous tab in the flat order the tab list shows, which is the one gesture a phone's tab
 * strip has always had.
 */
ensureIcons();

watch(
    () => frontTab.value,
    (tab) => tab && loadTabContainers([tab]),
    { immediate: true }
);

const title = computed(() =>
    frontTab.value ? tabTitle(frontTab.value) : activeGroup.value ? "New tab" : "New workspace"
);
const workspaceName = computed(() => (activeGroup.value ? activeGroup.value.name.trim() || "Untitled" : undefined));
const position = computed(() => {
    const index = flatTabs.value.findIndex((entry) => entry.tab.id === frontTab.value?.id);
    return index >= 0 && flatTabs.value.length > 1 ? `${index + 1} of ${flatTabs.value.length}` : undefined;
});

function close(): void {
    const pane = frontPane.value;
    const tab = frontTab.value;
    if (pane && tab) {
        closeTab(pane.id, tab.id);
    }
}

function closeOthers(): void {
    const tab = frontTab.value;
    for (const pane of new Set(flatTabs.value.map((entry) => entry.paneId))) {
        const keep = flatTabs.value.find((entry) => entry.paneId === pane && entry.tab.id === tab?.id);
        if (keep) {
            closeOtherTabs(pane, keep.tab.id);
        } else {
            for (const entry of flatTabs.value.filter((candidate) => candidate.paneId === pane)) {
                closeTab(pane, entry.tab.id);
            }
        }
    }
}

function share(): void {
    const id = frontTab.value?.containerId;
    if (id) {
        openSharing(id);
    }
}

// --- the swipe ------------------------------------------------------------------------------------

/**
 * Horizontal, a finger's width at least, and clearly more sideways than down. The title follows the
 * finger while it moves — damped, so it reads as "this will change" rather than as dragging text off
 * the screen — and springs back when it lets go.
 */
const SWIPE = 56;
const offset = ref(0);
let start: { x: number; y: number; id: number } | undefined;

function onPointerDown(event: PointerEvent): void {
    if (event.pointerType === "mouse") {
        return;
    }
    start = { x: event.clientX, y: event.clientY, id: event.pointerId };
}

function onPointerMove(event: PointerEvent): void {
    if (!start || event.pointerId !== start.id) {
        return;
    }
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dy) > Math.abs(dx)) {
        offset.value = 0;
        return;
    }
    offset.value = dx * 0.35;
}

function onPointerUp(event: PointerEvent): void {
    if (!start || event.pointerId !== start.id) {
        return;
    }
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    start = undefined;
    offset.value = 0;
    if (Math.abs(dx) >= SWIPE && Math.abs(dx) > Math.abs(dy) * 1.5) {
        stepTab(dx < 0 ? 1 : -1);
    }
}

function onPointerCancel(): void {
    start = undefined;
    offset.value = 0;
}
</script>

<template>
    <header
        :class="
            cn(
                'absolute inset-x-0 top-0 z-20 flex h-(--mobile-head) items-center gap-1 border-b bg-background pr-1 pl-2',
                'transition-transform duration-200 ease-out motion-reduce:transition-none',
                barsHidden && '-translate-y-full'
            )
        "
        :inert="barsHidden"
        data-testid="mobile-header"
    >
        <button
            type="button"
            class="flex size-11 shrink-0 items-center justify-center rounded-lg outline-none transition-transform focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-90"
            :aria-label="workspaceName ? `Workspace ${workspaceName}` : 'Workspaces'"
            data-testid="mobile-header-workspace"
            @click="showScreen('workspace')"
        >
            <WorkspaceTile :group="activeGroup" current size="sm" />
        </button>

        <div
            class="flex min-w-0 flex-1 touch-pan-y flex-col justify-center px-1 select-none"
            :style="{
                transform: offset ? `translateX(${offset}px)` : undefined,
                transition: offset ? 'none' : 'transform 200ms cubic-bezier(0.2, 0.9, 0.3, 1.2)'
            }"
            data-testid="mobile-header-title"
            @pointerdown="onPointerDown"
            @pointermove="onPointerMove"
            @pointerup="onPointerUp"
            @pointercancel="onPointerCancel"
        >
            <span :class="cn('truncate text-[0.9375rem] leading-tight font-semibold', frontTab?.preview && 'italic')">
                {{ title }}
            </span>
            <span v-if="workspaceName" class="truncate text-xs leading-tight text-muted-foreground">
                {{ workspaceName }}<template v-if="position"> · {{ position }}</template>
            </span>
        </div>

        <TabCountButton />

        <DropdownMenu>
            <DropdownMenuTrigger as-child>
                <Button
                    variant="ghost"
                    size="icon"
                    class="size-11 shrink-0 text-muted-foreground"
                    aria-label="Tab menu"
                    data-testid="mobile-tab-menu"
                >
                    <Ellipsis class="size-5" />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" class="w-56">
                <DropdownMenuItem @select="openStartPage()">
                    <Plus class="text-muted-foreground" />
                    New tab
                </DropdownMenuItem>
                <DropdownMenuItem v-if="frontTab?.containerId" @select="share">
                    <Share2 class="text-muted-foreground" />
                    Sharing…
                </DropdownMenuItem>
                <DropdownMenuSeparator v-if="frontTab" />
                <DropdownMenuItem v-if="frontTab" data-testid="mobile-close-tab" @select="close">
                    <X class="text-muted-foreground" />
                    Close tab
                </DropdownMenuItem>
                <DropdownMenuItem v-if="flatTabs.length > 1" @select="closeOthers">
                    <CopyX class="text-muted-foreground" />
                    Close other tabs
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    </header>
</template>
