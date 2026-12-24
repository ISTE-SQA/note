<script setup lang="ts">
import BrandMark from "@/components/BrandMark.vue";
import ControlsSpacer from "@/components/layout/ControlsSpacer.vue";
import NotificationBell from "@/components/notifications/NotificationBell.vue";
import RailFolder from "@/components/rail/RailFolder.vue";
import ViewGroupButton from "@/components/rail/ViewGroupButton.vue";
import { ensureIcons } from "@/components/sidebar/icons";
import { ScrollArea } from "@note/ui/scroll-area";
import { Separator } from "@note/ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@note/ui/tooltip";
import { theme, toggleTheme } from "@/lib/theme";
import { cn } from "@note/ui/lib/utils";
import {
    activeGroupId,
    ensureViewGroupsLoaded,
    foldTogether,
    moveViewGroup,
    newWorkspacePage,
    openGroups,
    savedGroups,
    viewGroups
} from "@/state/layout";
import {
    groupDragPayload,
    isGroupDrag,
    railAccepts,
    railItems,
    endGroupDrag,
    type RailDropSide,
    type RailItem
} from "@/state/rail";
import { reachability, reachabilityLabel } from "@/state/reachability";
import { offlineState, watchCopy } from "@/lib/offline";
import { openSettings } from "@/state/settings";
import { sidebarVisible, toggleSidebar } from "@/state/shell";
import type { ViewGroup } from "@note/protocol";
import { Moon, Plus, Settings, Sun } from "@lucide/vue";
import { computed, onMounted, onUnmounted } from "vue";

/**
 * The side rail — the leftmost column of the shell, always visible.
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
/**
 * What the local copy is doing, on the one tile that already stands for "this session and this
 * machine" (ADR 0103).
 *
 * The copy's progress used to exist only inside Settings → Offline, so a walk making a hundred
 * thousand requests was invisible unless that one tab happened to be open — and the line the app *did*
 * show while it ran, "Nothing is waiting to be sent", is about the outbox: a true answer to a question
 * nobody was asking. This is the smallest honest fix: the dot the tile already draws for the
 * connection gains a sibling state, and the tooltip says the number.
 *
 * Only in the desktop app; `watchCopy` stands down in a browser, where there is no copy.
 *
 * On the dot itself the copy **outranks** the connection while it runs, because busy is the more
 * surprising of the two facts and the tooltip beside it still says both. A double quote in a comment
 * inside the class expression ends the attribute, which is why this is here rather than there.
 */
const copying = computed(() => {
    const progress = offlineState.value?.backfill;
    return progress?.state === "running" || progress?.state === "waiting" ? progress : undefined;
});

const copyLabel = computed(() => {
    const progress = copying.value;
    if (!progress) {
        return undefined;
    }
    if (progress.state === "waiting") {
        return "Copying — waiting for the server's rate limit";
    }
    const known = Number.isFinite(progress.discovered) ? progress.discovered : 0;
    return known > 0 ? `Copying ${progress.containers} of ${known}` : `Copying — ${progress.containers} so far`;
});

let stopCopyWatch: (() => void) | undefined;
onMounted(() => {
    stopCopyWatch = watchCopy();
});
onUnmounted(() => stopCopyWatch?.());

const railButton = cn(
    "flex size-10 shrink-0 items-center justify-center rounded-lg text-foreground/70",
    "transition-colors hover:bg-accent hover:text-accent-foreground",
    "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
);

onMounted(() => {
    void ensureViewGroupsLoaded();
    // View group icons are lucide names resolved at runtime; the icon chunk is lazy.
    ensureIcons();
});

/**
 * A pinned group that is also open appears once, in the saved section, where it shows both states.
 * Listing it twice would make "the current one" ambiguous — two tiles, one lit.
 */
const unpinnedOpenGroups = computed(() => openGroups.value.filter((group) => !group.pinned));
/**
 * Below the saved layouts whenever there are any — with open ones after it or only the `+`. The `+` is
 * not a saved layout, and without the line it read as the last of them.
 */
const showSeparator = computed(() => savedGroups.value.length > 0);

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
function taken(event: DragEvent, saved: boolean): ViewGroup | undefined {
    if (!isGroupDrag(event)) {
        return undefined;
    }
    event.preventDefault();
    event.stopPropagation();
    const id = groupDragPayload(event);
    endGroupDrag();
    const group = id ? viewGroups.value.find((other) => other.id === id) : undefined;
    // The half of the rail a tile is in is what it *is*, not where it was dropped: every target in the
    // other half has already refused to be one, and this is the backstop for the drag whose payload
    // could not be read until now (`railAccepts`).
    return group?.pinned === saved ? group : undefined;
}

/**
 * What a drop on the rail does, in one place, because every one of these gestures is the same two
 * decisions: **where in the order** the tile goes, and **which folder** it comes out in.
 *
 * - on a tile → the two of them become a folder, or the dragged one joins the folder that tile is
 *   already in. This is the gesture everybody knows from a phone's home screen.
 * - on a folder → it joins that folder, at the end.
 * - above or below either → it lands there, at the top level, which is also how a tile is taken *out*
 *   of a folder.
 *
 * **Nothing here saves or unsaves a workspace, and nothing crosses between the halves** — see
 * `railAccepts`. Each of these takes the section it belongs to and refuses anything from the other one.
 */
async function dropAtItem(
    event: DragEvent,
    items: RailItem[],
    index: number,
    side: RailDropSide,
    saved: boolean
): Promise<void> {
    const dragged = taken(event, saved);
    const item = items[index];
    if (!dragged || !item) {
        return;
    }
    if (side !== "on") {
        // Beside a tile is the rail's own order, folder or no folder: a tile dropped between two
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
async function dropInFolder(event: DragEvent, afterId: string | null, folder: string, saved: boolean): Promise<void> {
    const dragged = taken(event, saved);
    if (!dragged) {
        return;
    }
    await moveViewGroup(dragged.id, afterId, folder);
}

/**
 * A drop on a section but on nothing in it — the margins either side of a folder box, the run below the
 * last tile. It is the top level, at the end, and it is the roomiest way out of a folder.
 */
async function dropInSection(event: DragEvent, afterId: string | null, saved: boolean): Promise<void> {
    const dragged = taken(event, saved);
    if (!dragged) {
        return;
    }
    await moveViewGroup(dragged.id, afterId, null);
}

/**
 * A section takes its own kind, and **stops the event when it does not**.
 *
 * Stopping it is the point: the `nav` cancels everything that reaches it, so that crossing the rail's
 * furniture does not flash the forbidden cursor, and a section that merely declined would have its
 * refusal cancelled by the handler above it. Stopped here, nothing cancels the event, and the pointer
 * says "you cannot put that here" for the whole height of the wrong half.
 */
function sectionDragOver(event: DragEvent, saved: boolean): void {
    if (!isGroupDrag(event)) {
        return;
    }
    if (!railAccepts(saved)) {
        event.stopPropagation();
        return;
    }
    allowDrop(event);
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
 * behind it, and a workspace comes into existence when something is opened from there.
 *
 * Nothing closes the workspace that was current — it stays open, and that is a property of not calling
 * `closeViewGroup`, which is why there is no code for it here.
 */
function newGroup(): void {
    newWorkspacePage();
}

/** With no workspace open, the `+` is where the window is, and is drawn as such. */
const onNewPage = computed(() => activeGroupId.value === undefined);
</script>

<template>
    <!-- `w-14`, not `w-12`: a folder has to be visibly wider than a workspace to read as a box holding
         them, and 44 pixels of box needs a column of 56 to sit in.

         The border goes clear, rather than away, while the sidebar is closed. The sidebar's divider
         stays rendered so it can be dragged back out, and with no sidebar between them it stood right
         beside this border: two hairlines, an edge twice as heavy as every other divider. The one
         kept is the divider, because it is the one that answers the pointer, and the border keeps
         its pixel so the column — and every tile centred in it — does not shift by half of one when
         the sidebar is toggled. -->
    <nav
        class="flex w-14 shrink-0 flex-col items-center gap-1 border-r py-1.5"
        :class="!sidebarVisible && 'border-r-transparent'"
        aria-label="Workspaces"
        data-testid="side-rail"
        @dragenter="allowDrop"
        @dragover="allowDrop"
        @drop="swallowDrop"
    >
        <ControlsSpacer />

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
                    The saved layouts, then the open ones. The split is a *reading* of the tiles, not a
                    pair of buckets to sort them into: a drag reorders and files into folders within one
                    half and never crosses, so nothing here can save or unsave a workspace.
                -->
                <div
                    class="flex w-full flex-col items-center gap-1"
                    data-testid="rail-section-saved"
                    @dragenter="sectionDragOver($event, true)"
                    @dragover="sectionDragOver($event, true)"
                    @drop="dropInSection($event, savedGroups.at(-1)?.id ?? null, true)"
                >
                    <template
                        v-for="(item, index) in savedItems"
                        :key="item.kind === 'folder' ? item.name : item.group.id"
                    >
                        <RailFolder
                            v-if="item.kind === 'folder'"
                            :folder="item"
                            @drop-at="(event, side) => dropAtItem(event, savedItems, index, side, true)"
                            @drop-inside="(event, afterId) => dropInFolder(event, afterId, item.name, true)"
                        />
                        <ViewGroupButton
                            v-else
                            :group="item.group"
                            @drop-at="(event, side) => dropAtItem(event, savedItems, index, side, true)"
                        />
                    </template>
                </div>

                <div v-if="showSeparator" class="w-7 py-1">
                    <Separator />
                </div>

                <div
                    class="flex w-full flex-col items-center gap-1"
                    data-testid="rail-section-open"
                    @dragenter="sectionDragOver($event, false)"
                    @dragover="sectionDragOver($event, false)"
                    @drop="dropInSection($event, unpinnedOpenGroups.at(-1)?.id ?? null, false)"
                >
                    <template
                        v-for="(item, index) in openItems"
                        :key="item.kind === 'folder' ? item.name : item.group.id"
                    >
                        <RailFolder
                            v-if="item.kind === 'folder'"
                            :folder="item"
                            @drop-at="(event, side) => dropAtItem(event, openItems, index, side, false)"
                            @drop-inside="(event, afterId) => dropInFolder(event, afterId, item.name, false)"
                        />
                        <ViewGroupButton
                            v-else
                            :group="item.group"
                            @drop-at="(event, side) => dropAtItem(event, openItems, index, side, false)"
                        />
                    </template>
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

        <!--
            The bell and the tray behind it are one component (`NotificationBell`), because a popover
            needs its trigger. The rail says where it goes and hands it the tile's class; it knows
            nothing about notifications any more.
        -->
        <NotificationBell :class="railButton" />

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
                    :class="cn(railButton, 'relative')"
                    :aria-label="`Settings and account — ${reachabilityLabel.toLowerCase()}${copyLabel ? `, ${copyLabel.toLowerCase()}` : ''}`"
                    data-testid="rail-settings"
                    @click="openSettings()"
                >
                    <Settings class="size-5" />
                    <!--
                        Whether this window is talking to the server, on the tile that already stands
                        for "this session and this machine".

                        Green is drawn as well as red on purpose. An indicator that is only ever there
                        when something is wrong cannot be told apart from one that is broken, and the
                        question people actually ask is "is it just me" — which needs an answer in both
                        directions. It is small and dim while everything is fine and only loud when it
                        is not.
                    -->
                    <span
                        :class="
                            cn(
                                'absolute right-0.5 bottom-0.5 rounded-full ring-2 ring-background transition-all',
                                reachability === 'online' && 'size-1.5 bg-emerald-500/70',
                                reachability === 'connecting' && 'size-2 animate-pulse bg-amber-500',
                                reachability === 'offline' && 'size-2 bg-red-500',
                                copying && 'size-2 animate-pulse bg-sky-500'
                            )
                        "
                        aria-hidden="true"
                        :data-state="reachability"
                        data-testid="rail-connection-dot"
                    />
                </button>
            </TooltipTrigger>
            <TooltipContent side="right">
                Settings and account · {{ reachabilityLabel }}
                <template v-if="copyLabel"> · {{ copyLabel }}</template>
            </TooltipContent>
        </Tooltip>
    </nav>
</template>
