<script setup lang="ts">
import BrandMark from "@/components/BrandMark.vue";
import ViewGroupButton from "@/components/rail/ViewGroupButton.vue";
import { ensureIcons } from "@/components/sidebar/icons";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { createViewGroup, ensureViewGroupsLoaded, openGroups, savedGroups } from "@/state/layout";
import { centreOpen, ensureNotificationsLoaded, unreadCount } from "@/state/notifications";
import { openPalette } from "@/state/search";
import { openSettings } from "@/state/settings";
import { agentPanelRequested, sidebarVisible, toggleAgentPanel, toggleSidebar } from "@/state/shell";
import { Bell, Bot, Plus, Search, Settings } from "@lucide/vue";
import { computed, onMounted } from "vue";

/**
 * The side rail — the leftmost column of the shell, always visible (Note.md §6.1).
 *
 * Everything here is a door to somewhere else: the mark opens the hierarchical sidebar, the middle is
 * the list of view groups, the bottom is the things that are not a view group at all — the agent,
 * search, notifications, and settings, which is the account too. It owns no state of its own beyond
 * `state/shell.ts`; the view groups live in `state/layout.ts`, server-side per user, because a saved
 * layout that only survived in this browser would not be saved.
 *
 * It is deliberately not tinted. A rail with a surface colour of its own reads as a separate app
 * bolted to the side of this one; the border is enough to say where the window's furniture ends and
 * its content begins, and it leaves the one coloured thing on screen — the group you are in — with
 * nothing to compete against.
 */

/** One class for every non-view-group tile, so the rail reads as one column and not six buttons. */
const railButton = cn(
    "flex size-10 shrink-0 items-center justify-center rounded-lg text-foreground/70",
    "transition-colors hover:bg-accent hover:text-accent-foreground",
    "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
);

onMounted(() => {
    void ensureViewGroupsLoaded();
    void ensureNotificationsLoaded();
    // View group icons are lucide names resolved at runtime; the icon chunk is lazy.
    ensureIcons();
});

/**
 * A pinned group that is also open appears once, in the saved section, where it shows both states.
 * Listing it twice would make "the current one" ambiguous — two tiles, one lit.
 */
const unpinnedOpenGroups = computed(() => openGroups.value.filter((group) => !group.pinned));
const showSeparator = computed(() => savedGroups.value.length > 0 && unpinnedOpenGroups.value.length > 0);

/**
 * Creates a group and switches to it. Nothing closes the previous one — that is the spec's "keeps the
 * current one open", and it is a property of *not* calling `closeViewGroup`, which is why there is no
 * code for it here.
 */
function newGroup(): void {
    void createViewGroup({ activate: true });
}

/**
 * Named on the search tooltip. The shortcut itself is bound in `lib/shell-bindings.ts`; this only has
 * to name the key the way this platform's users expect to read it.
 */
const searchShortcut = computed(() =>
    typeof navigator !== "undefined" && /mac/i.test(navigator.platform) ? "⌘K" : "Ctrl K"
);

/** Capped visually: past nine the exact number stops being information a badge can carry. */
const badgeLabel = computed(() => (unreadCount.value > 9 ? "9+" : String(unreadCount.value)));

function toggleNotifications(): void {
    centreOpen.value = !centreOpen.value;
}

/**
 * The agent has two doors — this one and §6.1's global double-tap Shift — and they differ by design.
 * A tile in a rail is something you press to show a panel and press again to put it away, like the
 * mark above it does for the sidebar; the shortcut only ever opens, and focuses the composer.
 */
function openAgent(): void {
    toggleAgentPanel();
}
</script>

<template>
    <nav
        class="flex w-12 shrink-0 flex-col items-center gap-1 border-r py-1.5"
        aria-label="View groups"
        data-testid="side-rail"
    >
        <Tooltip>
            <TooltipTrigger as-child>
                <button
                    type="button"
                    :class="railButton"
                    :aria-label="sidebarVisible ? 'Hide the sidebar' : 'Show the sidebar'"
                    :aria-pressed="sidebarVisible"
                    data-testid="rail-logo"
                    @click="toggleSidebar"
                >
                    <BrandMark class="size-7" />
                </button>
            </TooltipTrigger>
            <TooltipContent side="right">{{ sidebarVisible ? "Hide the sidebar" : "Show the sidebar" }}</TooltipContent>
        </Tooltip>

        <!-- Boxed rather than classed: the primitive's own `w-full` is an attribute selector and beats
             a plain width, so the inset has to come from a parent. -->
        <div class="w-7 py-1">
            <Separator />
        </div>

        <ScrollArea class="min-h-0 w-full flex-1">
            <div class="flex flex-col items-center gap-1 py-0.5">
                <ViewGroupButton v-for="group in savedGroups" :key="group.id" :group="group" />

                <div v-if="showSeparator" class="w-7 py-1">
                    <Separator />
                </div>

                <ViewGroupButton v-for="group in unpinnedOpenGroups" :key="group.id" :group="group" />

                <Tooltip>
                    <TooltipTrigger as-child>
                        <button
                            type="button"
                            :class="railButton"
                            aria-label="New view group"
                            data-testid="rail-new-view-group"
                            @click="newGroup"
                        >
                            <Plus class="size-5" />
                        </button>
                    </TooltipTrigger>
                    <TooltipContent side="right">New view group</TooltipContent>
                </Tooltip>
            </div>
        </ScrollArea>

        <Tooltip>
            <TooltipTrigger as-child>
                <button
                    type="button"
                    :class="cn(railButton, agentPanelRequested && 'bg-brand/15 text-foreground')"
                    aria-label="Agent"
                    :aria-pressed="agentPanelRequested"
                    data-testid="rail-agent"
                    @click="openAgent"
                >
                    <Bot class="size-5" />
                </button>
            </TooltipTrigger>
            <TooltipContent side="right">Agent — double-tap Shift</TooltipContent>
        </Tooltip>

        <Tooltip>
            <TooltipTrigger as-child>
                <button
                    type="button"
                    :class="railButton"
                    aria-label="Search everything"
                    data-testid="shell-search"
                    @click="openPalette()"
                >
                    <Search class="size-5" />
                </button>
            </TooltipTrigger>
            <TooltipContent side="right">Search — {{ searchShortcut }}</TooltipContent>
        </Tooltip>

        <Tooltip>
            <TooltipTrigger as-child>
                <button
                    type="button"
                    :class="cn(railButton, 'relative')"
                    :aria-label="unreadCount > 0 ? `Notifications, ${unreadCount} unread` : 'Notifications'"
                    :aria-expanded="centreOpen"
                    data-testid="rail-notifications"
                    @click="toggleNotifications"
                >
                    <Bell class="size-5" />
                    <span
                        v-if="unreadCount > 0"
                        class="absolute top-1 right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-brand px-1 text-[0.625rem] leading-none font-semibold text-brand-foreground"
                        aria-hidden="true"
                        data-testid="rail-unread-badge"
                    >
                        {{ badgeLabel }}
                    </span>
                </button>
            </TooltipTrigger>
            <TooltipContent side="right">
                {{ unreadCount > 0 ? `Notifications (${badgeLabel})` : "Notifications" }}
            </TooltipContent>
        </Tooltip>

        <!--
            One tile for settings *and* the account. There used to be two, and the second one's menu
            offered a name, a connection light and a way out — all of which are things about you and
            this session, which is what a settings dialog is for. Two doors to one room is one door
            too many in a column this narrow.
        -->
        <Tooltip>
            <TooltipTrigger as-child>
                <button
                    type="button"
                    :class="railButton"
                    aria-label="Settings and account"
                    data-testid="rail-settings"
                    @click="openSettings()"
                >
                    <Settings class="size-5" />
                </button>
            </TooltipTrigger>
            <TooltipContent side="right">Settings and account</TooltipContent>
        </Tooltip>
    </nav>
</template>
