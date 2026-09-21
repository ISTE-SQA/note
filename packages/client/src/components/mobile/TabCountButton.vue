<script setup lang="ts">
import { activeGroup } from "@/state/layout";
import { flatTabs, mobileScreen, showScreen } from "@/state/mobile";
import { cn } from "@note/ui/lib/utils";
import { computed } from "vue";

/**
 * The tab count in the top right corner: the tabs of this workspace, and nothing else.
 *
 * It is on the page, while something is open, and on the tab list — nowhere else: on the tree, the
 * notifications or the workspaces it would be a button about something that screen is not showing.
 * Outlined, it opens the tab list; filled, on the tab list itself, it goes back to the page. Drawn in the
 * workspace's colour, so it also says whose tabs these are.
 */
const active = computed(() => mobileScreen.value === "tabs");
const count = computed(() => flatTabs.value.length);
const label = computed(() => (count.value > 99 ? "99+" : String(count.value)));
const color = computed(() =>
    activeGroup.value?.color ? `var(--note-label-${activeGroup.value.color})` : "var(--brand)"
);

function toggle(): void {
    showScreen(active.value ? "page" : "tabs");
}
</script>

<template>
    <button
        type="button"
        class="flex size-11 shrink-0 items-center justify-center rounded-md transition-transform outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-90"
        :style="{ '--count-color': color }"
        :aria-label="active ? 'Back to the page' : `Tabs, ${count} open`"
        :aria-pressed="active"
        data-testid="mobile-tab-count"
        @click="toggle"
    >
        <span
            :class="
                cn(
                    'flex h-6 min-w-6 items-center justify-center rounded-md border-2 border-(--count-color) px-1 text-xs font-bold tabular-nums',
                    active ? 'bg-(--count-color) text-background' : 'text-(--count-color)'
                )
            "
        >
            {{ label }}
        </span>
    </button>
</template>
