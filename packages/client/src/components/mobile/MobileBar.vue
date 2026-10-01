<script setup lang="ts">
import WorkspaceTile from "@/components/mobile/WorkspaceTile.vue";
import { resolveIcon } from "@/components/sidebar/icons";
import { cornerButtons } from "@/state/corner";
import { typing } from "@/state/keyboard";
import { activeGroup } from "@/state/layout";
import { awayScreens, barsHidden, mobileScreen, searchAgain, showScreen, toggleScreen } from "@/state/mobile";
import { ensureNotificationsLoaded, unreadCount } from "@/state/notifications";
import { Badge } from "@note/ui/badge";
import { cn } from "@note/ui/lib/utils";
import { Bell, Folder, Search } from "@lucide/vue";
import { computed, onMounted, ref, toValue, watch } from "vue";

/**
 * The bottom bar: the rail, the sidebar, the bell and the corner button, turned into five places.
 *
 * - **Browse** is the sidebar's tree.
 * - **Search** is the start page's search as a screen of its own (`MobileSearch`): what it opens is a
 *   tab, and a search given up on leaves nothing behind. It used to open a start tab.
 * - **The middle** is the workspace you are in, drawn as its tile and named under it. From the page it
 *   opens the workspace screen: the others beside it, and its tabs. From Browse, Search, Activity or
 *   the agent's draft it is the way back to the tab you were on (asked for on 2026-10-01) — those are
 *   places beside the tabs, and the tile is what stands for them.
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
 * The one that is open is drawn in the brand colour. Pressing it again **stays** (2026-10-01): the way
 * back to the tab is the middle, and a door that closed when pressed twice sent a second tap — the
 * one that comes from not being sure the first one landed — back to where it started. On Search it
 * puts the caret back in the box, as the agent's does in its own.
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
    () =>
        (mobileScreen.value === "page" || mobileScreen.value === "view") &&
        corner.value !== undefined &&
        toValue(corner.value.hidden) === true
);
const badgeLabel = computed(() => (unreadCount.value > 9 ? "9+" : String(unreadCount.value)));
const workspaceLabel = computed(() => (activeGroup.value ? activeGroup.value.name.trim() || "Untitled" : "Workspace"));

watch(
    () => [corner.value?.id, corner.value ? toValue(corner.value.label) : undefined, onCorner.value] as const,
    ([id, label, current], previous) => {
        if (label && (!current || !cornerName.value || id !== previous?.[0])) {
            cornerName.value = label;
        }
    },
    { immediate: true }
);

function workspace(): void {
    if (awayScreens.has(mobileScreen.value)) {
        showScreen("page");
    } else {
        toggleScreen("workspace");
    }
}

/**
 * The page first and the plugin after, so that wherever the plugin puts things wins: the agent's
 * draft is a screen of its own on the phone, and its button puts that up — or, pressed on it, puts
 * the caret in the box.
 */
function agent(): void {
    if (mobileScreen.value !== "view") {
        showScreen("page");
    }
    corner.value?.onSelect();
}

function search(): void {
    if (mobileScreen.value === "search") {
        searchAgain.value += 1;
    } else {
        showScreen("search");
    }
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
                (barsHidden || typing) && 'translate-y-full'
            )
        "
        :inert="barsHidden || typing"
        aria-label="Shell"
        data-testid="mobile-bar"
    >
        <button
            type="button"
            :class="cn(item, mobileScreen === 'browse' ? current : idle)"
            :aria-pressed="mobileScreen === 'browse'"
            data-testid="mobile-bar-browse"
            @click="showScreen('browse')"
        >
            <Folder />
            <span>Browse</span>
        </button>

        <button
            type="button"
            :class="cn(item, mobileScreen === 'search' ? current : idle)"
            :aria-pressed="mobileScreen === 'search'"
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
            @click="workspace"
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
            @click="showScreen('activity')"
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
