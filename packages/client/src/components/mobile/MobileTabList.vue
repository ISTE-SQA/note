<script setup lang="ts">
import { ensureIcons } from "@/components/sidebar/icons";
import { useLongPressSort } from "@/lib/long-press-sort";
import { useSwipeAway } from "@/lib/swipe-away";
import { closeTab, moveTab } from "@/state/layout";
import { flatTabs, frontTab, showScreen, showTab, type FlatTab } from "@/state/mobile";
import { openStartPage } from "@/state/start";
import { loadTabContainers, tabIcon, tabTitle } from "@/state/tab-label";
import { Button } from "@note/ui/button";
import { cn } from "@note/ui/lib/utils";
import { Plus, X } from "@lucide/vue";
import { useTemplateRef, watch } from "vue";

/**
 * The active workspace's tabs as one plain list, in the order the layout holds them (`flatTabs`).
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

watch(
    () => flatTabs.value.map((entry) => entry.tab),
    (tabs) => loadTabContainers(tabs),
    { immediate: true }
);

function close(entry: FlatTab): void {
    closeTab(entry.paneId, entry.tab.id);
}

const list = useTemplateRef<HTMLElement>("list");

useLongPressSort(list, {
    axis: "y",
    onMove: (_group, from, to) => {
        const moved = flatTabs.value[from];
        if (!moved) {
            return;
        }
        const rest = flatTabs.value.filter((_, index) => index !== from);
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
        const entry = flatTabs.value.find((candidate) => candidate.tab.id === row.dataset.tabId);
        if (entry) {
            close(entry);
        }
    }
});

async function newTab(): Promise<void> {
    await openStartPage();
    showScreen("page");
}
</script>

<template>
    <ul ref="list" class="flex flex-col gap-1.5 px-3 pb-4" data-testid="mobile-tab-list">
        <li
            v-for="entry in flatTabs"
            :key="entry.tab.id"
            :class="
                cn(
                    'flex h-14 touch-pan-y items-center rounded-xl border pl-2 transition-colors select-none [-webkit-touch-callout:none]',
                    entry.tab.id === frontTab?.id ? 'border-brand/40 bg-brand/10' : 'bg-card'
                )
            "
            data-testid="mobile-tab"
            data-swipe-row
            data-sort-group="tabs"
            :data-tab-id="entry.tab.id"
            :data-current="entry.tab.id === frontTab?.id || undefined"
        >
            <button
                type="button"
                class="flex h-full min-w-0 flex-1 items-center gap-3 rounded-lg text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:opacity-70"
                :aria-current="entry.tab.id === frontTab?.id ? 'page' : undefined"
                @click="showTab(entry)"
            >
                <span
                    class="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
                >
                    <component :is="tabIcon(entry.tab)" class="size-4.5" />
                </span>
                <span class="truncate text-[0.9375rem] font-medium">
                    {{ tabTitle(entry.tab) }}
                </span>
            </button>
            <Button
                variant="ghost"
                size="icon"
                class="size-11 shrink-0 text-muted-foreground"
                :aria-label="`Close ${tabTitle(entry.tab)}`"
                data-testid="mobile-tab-close"
                @click="close(entry)"
            >
                <X class="size-4.5" />
            </Button>
        </li>

        <li>
            <button
                type="button"
                class="flex h-13 w-full items-center justify-center gap-2 rounded-xl bg-muted text-[0.9375rem] font-medium text-muted-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:bg-accent"
                data-testid="mobile-new-tab"
                @click="newTab"
            >
                <Plus class="size-4.5" />
                New tab
            </button>
        </li>
    </ul>
</template>
