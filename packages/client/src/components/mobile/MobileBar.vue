<script setup lang="ts">
import WorkspaceTile from "@/components/mobile/WorkspaceTile.vue";
import { resolveIcon } from "@/components/sidebar/icons";
import { cornerButtons } from "@/state/corner";
import { keyboardOpen } from "@/state/keyboard";
import { activeGroup } from "@/state/layout";
import { barsHidden, frontTab, mobileScreen, showScreen, toggleScreen } from "@/state/mobile";
import { ensureNotificationsLoaded, unreadCount } from "@/state/notifications";
import { openStartPage } from "@/state/start";
import { Badge } from "@note/ui/badge";
import { cn } from "@note/ui/lib/utils";
import { Bell, Folder, Search } from "@lucide/vue";
import { computed, onMounted, ref, toValue, watch } from "vue";

/**
 * The bottom bar: the rail, the sidebar, the bell and the corner button, turned into five places.
 *
 * - **Browse** is the sidebar's tree.
 * - **Search** is a new tab: the start page, which is the search, opened in the current workspace — or
 *   brought forward if the tab in front already is one.
 * - **The middle** is the workspace you are in, drawn as its tile and named under it. It opens the
 *   workspace screen: the others beside it, and its tabs.
 * - **Activity** is the notification tray, with the same unread count the bell carries.
 * - **The last** is whatever a plugin asked the corner for (ADR 0052) — the agent, today. With nothing
 *   there the bar has four places, not an empty fifth.
 *
 * The corner button's `hidden` is **not** obeyed here. On the desktop it hides the floating button
 * while an empty conversation is in front, because a door cannot lead where you already are. A bar is
 * not a floating button: a place that vanished while you stood in it would move the other four under
 * the thumb. So it stays, drawn as current, and pressing it does what the plugin says it does there —
 * for the agent, putting the caret in the box.
 *
 * The one that is open is drawn in the brand colour, and pressing it again goes back to the page.
 */
onMounted(() => {
    void ensureNotificationsLoaded();
});

const corner = computed(() => cornerButtons[0]);
/**
 * The name under the corner's place, kept from when it is not current. The agent's button renames
 * itself "New chat" while its conversation is in front, which is right for a floating button's tooltip
 * and wrong for a place in a bar: the place you are standing in would change its name under you.
 */
const cornerName = ref<string>();
const onCorner = computed(
    () => mobileScreen.value === "page" && corner.value !== undefined && toValue(corner.value.hidden) === true
);
const badgeLabel = computed(() => (unreadCount.value > 9 ? "9+" : String(unreadCount.value)));
const workspaceLabel = computed(() => (activeGroup.value ? activeGroup.value.name.trim() || "Untitled" : "Workspace"));

/**
 * A tab is the start page when it holds no container and its kind says so. The kind alone is not
 * enough: a tab keeps the kind it was opened as after a result has been opened into it.
 */
const startInFront = computed(() => frontTab.value?.containerId === null && frontTab.value.kind === "start");
const onSearch = computed(() => mobileScreen.value === "page" && startInFront.value);

watch(
    () => [corner.value?.id, corner.value ? toValue(corner.value.label) : undefined, onCorner.value] as const,
    ([id, label, current], previous) => {
        if (label && (!current || !cornerName.value || id !== previous?.[0])) {
            cornerName.value = label;
        }
    },
    { immediate: true }
);

async function search(): Promise<void> {
    if (!startInFront.value) {
        await openStartPage();
    }
    showScreen("page");
}

function agent(): void {
    corner.value?.onSelect();
    showScreen("page");
}

const item = cn(
    "relative flex min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-lg pt-1.5 pb-1",
    "text-[0.6875rem] leading-none font-medium outline-none select-none",
    "transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 [&>svg]:size-5",
    "[-webkit-tap-highlight-color:transparent] active:[&>*:first-child]:scale-90 [&>*:first-child]:transition-transform"
);
const idle = "text-muted-foreground";
const current = "text-brand";
</script>

<template>
    <nav
        :class="
            cn(
                'absolute inset-x-0 bottom-0 z-20 flex h-(--mobile-bar-height) border-t bg-background px-1 pb-(--mobile-safe-bottom)',
                'transition-transform duration-200 ease-out motion-reduce:transition-none',
                (barsHidden || keyboardOpen) && 'translate-y-full'
            )
        "
        :inert="barsHidden || keyboardOpen"
        aria-label="Shell"
        data-testid="mobile-bar"
    >
        <button
            type="button"
            :class="cn(item, mobileScreen === 'browse' ? current : idle)"
            :aria-pressed="mobileScreen === 'browse'"
            data-testid="mobile-bar-browse"
            @click="toggleScreen('browse')"
        >
            <Folder />
            <span>Browse</span>
        </button>

        <button
            type="button"
            :class="cn(item, onSearch ? current : idle)"
            :aria-pressed="onSearch"
            data-testid="mobile-bar-search"
            @click="search"
        >
            <Search />
            <span>Search</span>
        </button>

        <button
            type="button"
            :class="cn(item, mobileScreen === 'workspace' || mobileScreen === 'workspaces' ? current : idle)"
            :aria-pressed="mobileScreen === 'workspace' || mobileScreen === 'workspaces'"
            :aria-label="`Workspace ${workspaceLabel}`"
            data-testid="mobile-bar-workspace"
            @click="toggleScreen('workspace')"
        >
            <WorkspaceTile :group="activeGroup" current size="xs" class="my-[-2px]" />
            <span class="max-w-full truncate px-1">{{ workspaceLabel }}</span>
        </button>

        <button
            type="button"
            :class="cn(item, mobileScreen === 'activity' ? current : idle)"
            :aria-pressed="mobileScreen === 'activity'"
            :aria-label="unreadCount > 0 ? `Activity, ${unreadCount} unread` : 'Activity'"
            data-testid="mobile-bar-activity"
            @click="toggleScreen('activity')"
        >
            <span class="relative flex">
                <Bell class="size-5" />
                <Badge
                    v-if="unreadCount > 0"
                    class="absolute -top-1.5 -right-2.5 h-4 min-w-4 border-transparent bg-brand px-1 text-[0.625rem] leading-none font-semibold text-brand-foreground"
                    aria-hidden="true"
                    data-testid="mobile-bar-unread"
                >
                    {{ badgeLabel }}
                </Badge>
            </span>
            <span>Activity</span>
        </button>

        <button
            v-if="corner"
            type="button"
            :class="cn(item, onCorner ? current : idle)"
            :aria-pressed="onCorner"
            :data-testid="`mobile-bar-corner-${corner.id}`"
            @click="agent"
        >
            <component :is="resolveIcon(corner.icon)" />
            <span class="max-w-full truncate px-1">{{ cornerName }}</span>
        </button>
    </nav>
</template>
