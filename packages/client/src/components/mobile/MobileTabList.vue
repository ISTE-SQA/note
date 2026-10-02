<script setup lang="ts">
import { ensureIcons } from "@/components/sidebar/icons";
import TabPreview from "@/components/mobile/TabPreview.vue";
import { useLongPressSort } from "@/lib/long-press-sort";
import { useSwipeAway } from "@/lib/swipe-away";
import { closeTab, moveTab } from "@/state/layout";
import { flatTabs, frontTab, mobileScreen, showTab, type FlatTab } from "@/state/mobile";
import { openStartPage } from "@/state/start";
import { loadTabContainers, tabIcon, tabTitle } from "@/state/tab-label";
import { Button } from "@note/ui/button";
import { cn } from "@note/ui/lib/utils";
import { Plus, X } from "@lucide/vue";
import { shallowRef, useTemplateRef, watch, watchEffect } from "vue";

/**
 * The active workspace's tabs as a grid of cards, in the order the layout holds them (`flatTabs`),
 * each with a small picture of what it holds (`TabPreview`) — the way Chrome on Android shows tabs.
 *
 * The same rows on the tab-count screen and under the workspace strip, so closing or opening a tab
 * reads the same from either door.
 *
 * A long press lifts a row and it can be dragged to a new place (`useLongPressSort`). The layout is
 * the desktop's, so a tab dropped among another pane's tabs moves into that pane: going down it lands
 * after the last row it passed, going up before it, and so it stays beside the tab it was put next to.
 * A swipe sideways closes the row's tab (`useSwipeAway`).
 */
ensureIcons();

/**
 * The cards drawn: the workspace's tabs, except while the grid is on its way out to the page. Picking
 * another workspace changes the workspace and the screen in one tick, and without this the grid spent
 * its fade drawing a card — and starting a picture — for every tab of the workspace being opened.
 */
const cards = shallowRef<FlatTab[]>(flatTabs.value);
watchEffect(() => {
    if (mobileScreen.value !== "page") {
        cards.value = flatTabs.value;
    }
});

watch(
    () => cards.value.map((entry) => entry.tab),
    (tabs) => loadTabContainers(tabs),
    { immediate: true }
);

function close(entry: FlatTab): void {
    closeTab(entry.paneId, entry.tab.id);
}

const list = useTemplateRef<HTMLElement>("list");

useLongPressSort(list, {
    axis: "grid",
    onMove: (_group, from, to) => {
        const moved = cards.value[from];
        if (!moved) {
            return;
        }
        const rest = cards.value.filter((_, index) => index !== from);
        const anchor = to > from ? rest[to - 1] : rest[to];
        if (!anchor) {
            return;
        }
        const inPane = rest.filter((entry) => entry.paneId === anchor.paneId);
        const at = inPane.indexOf(anchor) + (to > from ? 1 : 0);
        moveTab(moved.tab.id, anchor.paneId, at);
    }
});

useSwipeAway(list, {
    onSwipe: (row) => {
        const entry = cards.value.find((candidate) => candidate.tab.id === row.dataset.tabId);
        if (entry) {
            close(entry);
        }
    }
});

/** The Search screen on the phone (`openStartPage`): a new tab is whatever is opened from there. */
function newTab(): void {
    void openStartPage();
}
</script>

<template>
    <ul ref="list" class="grid grid-cols-2 gap-3 px-3 pb-4" data-testid="mobile-tab-list">
        <li
            v-for="entry in cards"
            :key="entry.tab.id"
            :class="
                cn(
                    'flex h-52 touch-pan-y flex-col overflow-hidden rounded-xl border bg-card select-none [-webkit-touch-callout:none]',
                    entry.tab.id === frontTab?.id &&
                        'border-transparent ring-2 ring-brand ring-offset-1 ring-offset-background'
                )
            "
            data-testid="mobile-tab"
            data-swipe-row
            data-sort-group="tabs"
            :data-tab-id="entry.tab.id"
            :data-current="entry.tab.id === frontTab?.id || undefined"
        >
            <div class="flex h-9 shrink-0 items-center border-b pl-2.5">
                <component :is="tabIcon(entry.tab)" class="size-3.5 shrink-0 text-muted-foreground" />
                <span class="min-w-0 flex-1 truncate pl-1.5 text-[0.8125rem] font-medium">
                    {{ tabTitle(entry.tab) }}
                </span>
                <Button
                    variant="ghost"
                    size="icon"
                    class="size-9 shrink-0 text-muted-foreground"
                    :aria-label="`Close ${tabTitle(entry.tab)}`"
                    data-testid="mobile-tab-close"
                    @click="close(entry)"
                >
                    <X class="size-3.5" />
                </Button>
            </div>
            <button
                type="button"
                class="min-h-0 flex-1 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset active:opacity-70"
                :aria-label="tabTitle(entry.tab)"
                :aria-current="entry.tab.id === frontTab?.id ? 'page' : undefined"
                @click="showTab(entry)"
            >
                <TabPreview :container-id="entry.tab.containerId" :icon="tabIcon(entry.tab)" />
            </button>
        </li>

        <li>
            <button
                type="button"
                class="flex h-52 w-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed text-[0.875rem] text-muted-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:bg-accent"
                data-testid="mobile-new-tab"
                @click="newTab"
            >
                <Plus class="size-5" />
                New tab
            </button>
        </li>
    </ul>
</template>
