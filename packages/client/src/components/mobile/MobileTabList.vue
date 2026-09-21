<script setup lang="ts">
import { ensureIcons } from "@/components/sidebar/icons";
import { closeTab } from "@/state/layout";
import { flatTabs, frontTab, showScreen, showTab, type FlatTab } from "@/state/mobile";
import { openStartPage } from "@/state/start";
import { loadTabContainers, tabIcon, tabTitle } from "@/state/tab-label";
import { Button } from "@note/ui/button";
import { cn } from "@note/ui/lib/utils";
import { Plus, X } from "@lucide/vue";
import { watch } from "vue";

/**
 * The active workspace's tabs as one plain list, in the order the layout holds them (`flatTabs`).
 *
 * The same rows on the tab-count screen and under the workspace strip, so closing or opening a tab
 * reads the same from either door. A preview tab is italic, as it is on the desktop strip.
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

async function newTab(): Promise<void> {
    await openStartPage();
    showScreen("page");
}
</script>

<template>
    <ul class="flex flex-col gap-1.5 px-3 pb-4" data-testid="mobile-tab-list">
        <li
            v-for="entry in flatTabs"
            :key="entry.tab.id"
            :class="
                cn(
                    'flex h-14 items-center rounded-xl border pl-2 transition-colors',
                    entry.tab.id === frontTab?.id ? 'border-brand/40 bg-brand/10' : 'bg-card'
                )
            "
            data-testid="mobile-tab"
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
                <span :class="cn('truncate text-[0.9375rem] font-medium', entry.tab.preview && 'italic')">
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
                class="flex h-13 w-full items-center justify-center gap-2 rounded-xl border-2 border-dashed text-[0.9375rem] font-medium text-muted-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:bg-accent"
                data-testid="mobile-new-tab"
                @click="newTab"
            >
                <Plus class="size-4.5" />
                New tab
            </button>
        </li>
    </ul>
</template>
