<script setup lang="ts">
import MobileScreen from "@/components/mobile/MobileScreen.vue";
import MobileTabList from "@/components/mobile/MobileTabList.vue";
import WorkspaceMenu from "@/components/mobile/WorkspaceMenu.vue";
import WorkspaceTile from "@/components/mobile/WorkspaceTile.vue";
import { ensureIcons } from "@/components/sidebar/icons";
import {
    activateViewGroup,
    activeGroup,
    activeGroupId,
    closeEveryTab,
    newWorkspacePage,
    openGroups,
    savedGroups
} from "@/state/layout";
import { flatTabs, showScreen } from "@/state/mobile";
import { railItems } from "@/state/rail";
import { dropOnRailItem, reorderRailItems } from "@/state/workspace-order";
import { useLongPressSort } from "@/lib/long-press-sort";
import { ScrollArea, ScrollBar } from "@note/ui/scroll-area";
import { Button } from "@note/ui/button";
import { Separator } from "@note/ui/separator";
import { ChevronRight } from "@lucide/vue";
import { computed, useTemplateRef } from "vue";

/**
 * Behind the middle of the bottom bar: the workspace you are in, the others beside it, and its tabs.
 *
 * The rail turned on its side — saved, then open, then `+`, in the same order with the same tiles and
 * folders — above the same plain tab list the tab count opens. A tile switches to that workspace and
 * goes straight to the page, which shows the tab it had in front when it was last left; a row of the
 * list opens that tab.
 *
 * A folder is drawn as its box and opens the full list (`MobileWorkspaces`), which is where folders
 * can be read; a strip has no room to open one in place.
 *
 * A long press lifts a tile or a folder to move it along its half of the strip (`reorderRailItems`).
 * Let go over the middle of another tile and the two become a folder; over a folder, the tile joins it
 * (`dropOnRailItem`) — the gesture the rail's tiles and every phone's home screen share.
 */
ensureIcons();

/**
 * The two halves, each as the rail draws it: tiles, and a folder as one box where its first member
 * stood. The open half has folders too — a folder is a name on the workspace, saved or not.
 */
const sections = computed(() => [
    { key: "saved", items: railItems(savedGroups.value) },
    { key: "open", items: railItems(openGroups.value.filter((group) => !group.pinned)) }
]);
const itemsOf = (key: string) => sections.value.find((section) => section.key === key)?.items ?? [];
const name = computed(() => activeGroup.value?.name.trim() || (activeGroup.value ? "Untitled" : "New workspace"));

const strip = useTemplateRef<HTMLElement>("strip");
useLongPressSort(strip, {
    axis: "x",
    onMove: (group, from, to) => void reorderRailItems(itemsOf(group), from, to),
    onDropOn: (group, from, target) => void dropOnRailItem(itemsOf(group), from, target)
});

/**
 * Not awaited: the switch is local (`activateViewGroup`), and changing the screen in the same tick is
 * what lets the grid fading out keep the cards it shows (`MobileTabList`) instead of drawing the
 * workspace being switched to on its way out.
 */
function pick(id: string): void {
    void activateViewGroup(id);
    showScreen("page");
}

/** `+` is a place (§6.1): the start page with no workspace behind it, shown on the page. */
function newWorkspace(): void {
    newWorkspacePage();
    showScreen("page");
}
</script>

<template>
    <MobileScreen :title="name" testid="mobile-workspace-screen">
        <template #actions>
            <WorkspaceMenu v-if="activeGroup" :group="activeGroup" />
        </template>

        <div class="flex h-8 items-center justify-between pr-2 pl-4">
            <span class="text-sm text-muted-foreground select-none">Workspaces</span>
            <Button
                variant="ghost"
                size="sm"
                class="text-brand"
                data-testid="mobile-all-workspaces"
                @click="showScreen('workspaces')"
            >
                All
                <ChevronRight />
            </Button>
        </div>

        <ScrollArea class="w-full">
            <div ref="strip" class="flex w-max gap-1 px-2 pt-1 pb-3" data-testid="mobile-workspace-strip">
                <template v-for="(section, index) in sections" :key="section.key">
                    <div
                        v-if="index > 0 && section.items.length > 0 && sections[0]!.items.length > 0"
                        class="flex shrink-0 items-start px-1 pt-2"
                    >
                        <Separator orientation="vertical" class="h-10" />
                    </div>
                    <template
                        v-for="item in section.items"
                        :key="item.kind === 'folder' ? `folder:${item.name}` : item.group.id"
                    >
                        <button
                            v-if="item.kind === 'folder'"
                            type="button"
                            class="flex w-16 shrink-0 flex-col items-center gap-1.5 rounded-xl bg-background py-1 outline-none select-none transition-transform [-webkit-touch-callout:none] focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-95 data-[sort-target]:bg-brand/15 data-[sort-target]:ring-2 data-[sort-target]:ring-brand"
                            :aria-label="`Folder ${item.name}`"
                            data-testid="mobile-workspace-folder"
                            :data-sort-group="section.key"
                            @click="showScreen('workspaces')"
                        >
                            <!-- The folder's first four, as colour: the same 2 × 2 the rail's folder draws. -->
                            <span class="grid size-11 grid-cols-2 gap-1 rounded-xl bg-muted p-2">
                                <span
                                    v-for="member in item.members.slice(0, 4)"
                                    :key="member.id"
                                    class="rounded-[3px]"
                                    :class="member.color ? '' : 'bg-foreground/20'"
                                    :style="
                                        member.color ? { background: `var(--note-label-${member.color})` } : undefined
                                    "
                                />
                            </span>
                            <span class="max-w-16 truncate text-[0.6875rem] font-medium text-muted-foreground">{{
                                item.name
                            }}</span>
                        </button>
                        <button
                            v-else
                            type="button"
                            class="flex w-16 shrink-0 flex-col items-center gap-1.5 rounded-xl bg-background py-1 outline-none select-none transition-transform [-webkit-touch-callout:none] focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-95 data-[sort-target]:bg-brand/15 data-[sort-target]:ring-2 data-[sort-target]:ring-brand"
                            :aria-label="item.group.name.trim() || 'Untitled'"
                            :aria-current="item.group.id === activeGroupId ? 'true' : undefined"
                            data-testid="mobile-workspace-tile"
                            :data-group-id="item.group.id"
                            :data-sort-group="section.key"
                            @click="pick(item.group.id)"
                        >
                            <WorkspaceTile :group="item.group" :current="item.group.id === activeGroupId" size="lg" />
                            <span
                                class="max-w-16 truncate text-[0.6875rem]"
                                :class="
                                    item.group.id === activeGroupId
                                        ? 'font-semibold text-foreground'
                                        : 'font-medium text-muted-foreground'
                                "
                            >
                                {{ item.group.name.trim() || "Untitled" }}
                            </span>
                        </button>
                    </template>
                </template>

                <button
                    type="button"
                    class="flex w-16 shrink-0 flex-col items-center gap-1.5 rounded-xl bg-background py-1 outline-none select-none transition-transform [-webkit-touch-callout:none] focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-95 data-[sort-target]:bg-brand/15 data-[sort-target]:ring-2 data-[sort-target]:ring-brand"
                    aria-label="New workspace"
                    data-testid="mobile-new-workspace"
                    @click="newWorkspace"
                >
                    <WorkspaceTile size="lg" />
                    <span class="text-[0.6875rem] font-medium text-muted-foreground">New</span>
                </button>
            </div>
            <ScrollBar orientation="horizontal" />
        </ScrollArea>

        <Separator />

        <div class="flex items-center gap-2 pt-2 pr-2 pl-4">
            <p class="min-w-0 flex-1 truncate text-sm text-muted-foreground select-none">
                {{ name }} · {{ flatTabs.length }} {{ flatTabs.length === 1 ? "tab" : "tabs" }}
            </p>
            <Button
                v-if="flatTabs.length > 0"
                variant="ghost"
                size="sm"
                data-testid="mobile-close-all-tabs"
                @click="closeEveryTab()"
            >
                Close all
            </Button>
        </div>
        <MobileTabList />
    </MobileScreen>
</template>
