<script setup lang="ts">
import BrandMark from "@/components/BrandMark.vue";
import ViewGroupButton from "@/components/rail/ViewGroupButton.vue";
import { ensureIcons } from "@/components/sidebar/icons";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { theme, toggleTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { createViewGroup, ensureViewGroupsLoaded, openGroups, savedGroups } from "@/state/layout";
import { centreOpen, ensureNotificationsLoaded, unreadCount } from "@/state/notifications";
import { openSettings } from "@/state/settings";
import { sidebarVisible, toggleSidebar } from "@/state/shell";
import { Bell, Moon, Plus, Settings, Sun } from "@lucide/vue";
import { computed, onMounted } from "vue";

/**
 * The side rail — the leftmost column of the shell, always visible (Note.md §6.1).
 *
 * Everything here is a door to somewhere else: the mark opens the hierarchical sidebar, the middle is
 * the list of view groups, the bottom is the things that are not a view group at all — notifications,
 * and settings, which is the account too. It owns no state of its own beyond `state/shell.ts`; the
 * view groups live in `state/layout.ts`, where the **saved** ones are server-side per user — a saved
 * layout that only survived in this browser would not be saved — and the open ones are this browser's
 * alone, because where one window happens to be pointing is not news for the other machines.
 *
 * Two tiles used to live at the bottom and no longer do. **Search** left because it opened a page of
 * its own, and that page is now the start page every empty pane and every new tab already shows —
 * `Mod+K` still opens the palette over whatever is on screen. **The agent** left because a door in the
 * rail is as far as possible from the conversation it opens: it is a floating button in the bottom
 * right corner of the panes now (`ShellView`), beside the panel it summons.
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

/** Capped visually: past nine the exact number stops being information a badge can carry. */
const badgeLabel = computed(() => (unreadCount.value > 9 ? "9+" : String(unreadCount.value)));

function toggleNotifications(): void {
    centreOpen.value = !centreOpen.value;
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
            The theme, one tap away, because it is the one setting people change by time of day rather
            than by decision. It shows where it is going, not where it is — a moon means "make it
            dark", which is what a person reaching for it wants to read.
        -->
        <Tooltip>
            <TooltipTrigger as-child>
                <button
                    type="button"
                    :class="railButton"
                    :aria-label="theme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme'"
                    data-testid="rail-theme"
                    @click="toggleTheme()"
                >
                    <Sun v-if="theme === 'dark'" class="size-5" />
                    <Moon v-else class="size-5" />
                </button>
            </TooltipTrigger>
            <TooltipContent side="right">{{ theme === "dark" ? "Light theme" : "Dark theme" }}</TooltipContent>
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
