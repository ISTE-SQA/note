<script setup lang="ts">
import BrandMark from "@/components/BrandMark.vue";
import RailFolder from "@/components/rail/RailFolder.vue";
import ViewGroupButton from "@/components/rail/ViewGroupButton.vue";
import { ensureIcons } from "@/components/sidebar/icons";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { theme, toggleTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import {
    activeGroupId,
    ensureViewGroupsLoaded,
    foldTogether,
    moveViewGroup,
    newWorkspacePage,
    openGroups,
    savedGroups,
    saveViewGroupAsPinned,
    setViewGroupPinned,
    viewGroups
} from "@/state/layout";
import {
    groupDragPayload,
    isGroupDrag,
    railDragging,
    railItems,
    endGroupDrag,
    type RailDropSide,
    type RailItem
} from "@/state/rail";
import { centreOpen, ensureNotificationsLoaded, unreadCount } from "@/state/notifications";
import { openSettings } from "@/state/settings";
import { sidebarVisible, toggleSidebar } from "@/state/shell";
import type { ViewGroup } from "@note/protocol";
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

/** The two sections, as the boxes and tiles to draw: a folder stands where its first member stood. */
const savedItems = computed(() => railItems(savedGroups.value));
const openItems = computed(() => railItems(unpinnedOpenGroups.value));

// --- moving tiles around --------------------------------------------------------------------------

/**
 * The group a drop is carrying, and the end of the drag — or nothing, if this drop is not one of ours.
 *
 * Every handler below starts here, and none of them is reached from `dragover`. That distinction used
 * to be missing: the tile's hover handler and its drop handler were the same emit, so passing *over* a
 * tile on the way somewhere else folded the two of them together and ended the drag underneath the
 * pointer. Hovering is now indication only, in the tile itself; this is where anything happens.
 */
function taken(event: DragEvent): ViewGroup | undefined {
    if (!isGroupDrag(event)) {
        return undefined;
    }
    event.preventDefault();
    event.stopPropagation();
    const id = groupDragPayload(event);
    endGroupDrag();
    return id ? viewGroups.value.find((group) => group.id === id) : undefined;
}

/**
 * What a drop on the rail does, in one place, because every one of these gestures is the same two
 * decisions: **where in the order** the tile goes, and **which folder** it comes out in.
 *
 * - on a tile → the two of them become a folder, or the dragged one joins the folder that tile is
 *   already in. This is the gesture everybody knows from a phone's home screen.
 * - on a folder → it joins that folder, at the end.
 * - above or below either → it lands there, at the top level of the section, which is also how a tile
 *   is taken *out* of a folder.
 * - into the other section → saved becomes open, or open becomes saved, which is the same "Save
 *   layout" the tile's own menu offers.
 */
async function dropAtItem(
    event: DragEvent,
    items: RailItem[],
    index: number,
    section: "saved" | "open",
    side: RailDropSide
): Promise<void> {
    const dragged = taken(event);
    const item = items[index];
    if (!dragged || !item) {
        return;
    }
    await pinFor(dragged.id, section, dragged.pinned);

    if (side !== "on") {
        // Beside a tile is the section's own order, folder or no folder: a tile dropped between two
        // top-level tiles comes out of whatever box it was in, which is the only way back out by drag.
        const afterId = side === "before" ? (index > 0 ? lastIdOf(items[index - 1]!) : null) : lastIdOf(item);
        await moveViewGroup(dragged.id, afterId, null);
        return;
    }
    if (item.kind === "folder") {
        await moveViewGroup(dragged.id, item.members.at(-1)?.id ?? null, item.name);
        return;
    }
    // Onto a tile: a box holding both. One call, because it is two writes that must not be seen
    // half-done — see `foldTogether`.
    await foldTogether(dragged.id, item.group.id);
}

/** A drop inside an open folder: it joins that folder, in the place the pointer was. */
async function dropInFolder(
    event: DragEvent,
    afterId: string | null,
    section: "saved" | "open",
    folder: string
): Promise<void> {
    const dragged = taken(event);
    if (!dragged) {
        return;
    }
    await pinFor(dragged.id, section, dragged.pinned);
    await moveViewGroup(dragged.id, afterId, folder);
}

/** A drop on a section but on nothing in it: the end of that section, at the top level. */
async function dropInSection(event: DragEvent, section: "saved" | "open", afterId: string | null): Promise<void> {
    const dragged = taken(event);
    if (!dragged) {
        return;
    }
    await pinFor(dragged.id, section, dragged.pinned);
    await moveViewGroup(dragged.id, afterId, null);
}

/**
 * Crossing between the sections is the pin, and it is not symmetrical: an unpinned group lives only in
 * this browser, so saving it *creates* the server row that the rest of its life happens on.
 */
async function pinFor(id: string, section: "saved" | "open", pinned: boolean): Promise<void> {
    if (section === "saved" && !pinned) {
        await saveViewGroupAsPinned(id);
    } else if (section === "open" && pinned) {
        await setViewGroupPinned(id, false);
    }
}

/** Where a drop *after* this item lands: the item itself, or the last member of a folder. */
function lastIdOf(item: RailItem): string | null {
    return item.kind === "folder" ? (item.members.at(-1)?.id ?? null) : item.group.id;
}

/**
 * The rail takes a workspace **anywhere on it**, and says so from the first frame.
 *
 * On the `nav` as well as on the sections, and on `dragenter` as well as `dragover`, because the
 * flicker everybody sees during a drag is this: a browser treats an element as "no drop" until an
 * event over it has been cancelled, so every gap between two tiles, every separator, every pixel of
 * padding the pointer crosses on its way somewhere flashes the forbidden cursor. One handler at the
 * top means there is no such pixel — and the tiles, which cancel their own and stop the event, still
 * decide what a drop actually does.
 */
function allowDrop(event: DragEvent): void {
    if (!isGroupDrag(event)) {
        return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
    }
}

/** A drop on the rail's furniture rather than on any of its tiles: taken, and nothing done with it. */
function swallowDrop(event: DragEvent): void {
    if (isGroupDrag(event)) {
        event.preventDefault();
        endGroupDrag();
    }
}

/**
 * The `+` is a **place**, not a button that makes something: it shows the start page with no workspace
 * behind it, and a workspace comes into existence when something is opened from there (§6.1).
 *
 * Nothing closes the workspace that was current — that is the spec's "keeps the current one open", and
 * it is a property of not calling `closeViewGroup`, which is why there is no code for it here.
 */
function newGroup(): void {
    newWorkspacePage();
}

/** With no workspace open, the `+` is where the window is, and is drawn as such. */
const onNewPage = computed(() => activeGroupId.value === undefined);

/** Capped visually: past nine the exact number stops being information a badge can carry. */
const badgeLabel = computed(() => (unreadCount.value > 9 ? "9+" : String(unreadCount.value)));

function toggleNotifications(): void {
    centreOpen.value = !centreOpen.value;
}
</script>

<template>
    <!-- `w-14`, not `w-12`: a folder has to be visibly wider than a workspace to read as a box holding
         them, and 44 pixels of box needs a column of 56 to sit in. -->
    <nav
        class="flex w-14 shrink-0 flex-col items-center gap-1 border-r py-1.5"
        aria-label="Workspaces"
        data-testid="side-rail"
        @dragenter="allowDrop"
        @dragover="allowDrop"
        @drop="swallowDrop"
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
                <!--
                    The saved layouts, then the open ones, each its own drop area: which section a tile
                    lands in is what decides whether it is saved or only open here, so the sections are
                    the drop targets and the gaps inside them are the insertion points.
                -->
                <div
                    class="flex w-full flex-col items-center gap-1"
                    data-testid="rail-section-saved"
                    @dragenter="allowDrop"
                    @dragover="allowDrop"
                    @drop="dropInSection($event, 'saved', savedGroups.at(-1)?.id ?? null)"
                >
                    <template
                        v-for="(item, index) in savedItems"
                        :key="item.kind === 'folder' ? item.name : item.group.id"
                    >
                        <RailFolder
                            v-if="item.kind === 'folder'"
                            :folder="item"
                            @drop-at="(event, side) => dropAtItem(event, savedItems, index, 'saved', side)"
                            @drop-inside="(event, afterId) => dropInFolder(event, afterId, 'saved', item.name)"
                        />
                        <ViewGroupButton
                            v-else
                            :group="item.group"
                            @drop-at="(event, side) => dropAtItem(event, savedItems, index, 'saved', side)"
                        />
                    </template>
                    <!-- Somewhere to aim at while a tile is in the air: a section with nothing in it is
                         nothing to hit, and "save this layout" is exactly the drop that finds it empty. -->
                    <div
                        v-if="railDragging && savedItems.length === 0"
                        class="h-9 w-9 rounded-lg border border-dashed border-muted-foreground/40"
                        aria-hidden="true"
                        data-testid="rail-section-empty"
                    />
                </div>

                <div v-if="showSeparator" class="w-7 py-1">
                    <Separator />
                </div>

                <div
                    class="flex w-full flex-col items-center gap-1"
                    data-testid="rail-section-open"
                    @dragenter="allowDrop"
                    @dragover="allowDrop"
                    @drop="dropInSection($event, 'open', unpinnedOpenGroups.at(-1)?.id ?? null)"
                >
                    <template
                        v-for="(item, index) in openItems"
                        :key="item.kind === 'folder' ? item.name : item.group.id"
                    >
                        <RailFolder
                            v-if="item.kind === 'folder'"
                            :folder="item"
                            @drop-at="(event, side) => dropAtItem(event, openItems, index, 'open', side)"
                            @drop-inside="(event, afterId) => dropInFolder(event, afterId, 'open', item.name)"
                        />
                        <ViewGroupButton
                            v-else
                            :group="item.group"
                            @drop-at="(event, side) => dropAtItem(event, openItems, index, 'open', side)"
                        />
                    </template>
                    <div
                        v-if="railDragging && openItems.length === 0"
                        class="h-9 w-9 rounded-lg border border-dashed border-muted-foreground/40"
                        aria-hidden="true"
                        data-testid="rail-section-empty"
                    />
                </div>

                <Tooltip>
                    <TooltipTrigger as-child>
                        <button
                            type="button"
                            :class="cn(railButton, onNewPage && 'bg-brand/20 text-brand dark:bg-brand/30')"
                            aria-label="New workspace"
                            :aria-current="onNewPage ? 'true' : undefined"
                            data-testid="rail-new-view-group"
                            :data-current="onNewPage || undefined"
                            @click="newGroup"
                        >
                            <Plus class="size-5" />
                        </button>
                    </TooltipTrigger>
                    <TooltipContent side="right">New workspace</TooltipContent>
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
