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
    newWorkspacePage,
    openGroups,
    savedGroups
} from "@/state/layout";
import { flatTabs, showScreen } from "@/state/mobile";
import { railItems } from "@/state/rail";
import { Button } from "@note/ui/button";
import { Separator } from "@note/ui/separator";
import { ChevronRight } from "@lucide/vue";
import { computed } from "vue";

/**
 * Behind the middle of the bottom bar: the workspace you are in, the others beside it, and its tabs.
 *
 * The rail turned on its side — saved, then open, then `+`, in the same order with the same tiles and
 * folders — above the same plain tab list the tab count opens. Switching workspace and picking a tab
 * is therefore one screen: a tile swaps the list underneath, a row opens the page.
 *
 * A folder is drawn as its box and opens the full list (`MobileWorkspaces`), which is where folders
 * can be read; a strip has no room to open one in place.
 */
ensureIcons();

const saved = computed(() => railItems(savedGroups.value));
const open = computed(() => openGroups.value.filter((group) => !group.pinned));
const name = computed(() => activeGroup.value?.name.trim() || (activeGroup.value ? "Untitled" : "New workspace"));

function pick(id: string): void {
    void activateViewGroup(id);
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
            <span class="text-xs font-medium tracking-wide text-muted-foreground uppercase select-none"
                >Workspaces</span
            >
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

        <!-- Sideways, snapping to tiles, so a flick lands on one rather than between two. -->
        <div
            class="flex snap-x gap-1 overflow-x-auto overscroll-x-contain px-2 pt-1 pb-3 [scrollbar-width:none]"
            data-testid="mobile-workspace-strip"
        >
            <template v-for="item in saved" :key="item.kind === 'folder' ? `folder:${item.name}` : item.group.id">
                <button
                    v-if="item.kind === 'folder'"
                    type="button"
                    class="flex w-16 shrink-0 snap-start flex-col items-center gap-1.5 rounded-xl py-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-95 transition-transform"
                    :aria-label="`Folder ${item.name}`"
                    @click="showScreen('workspaces')"
                >
                    <!-- The folder's first four, as colour: the same 2 × 2 the rail's folder draws. -->
                    <span class="grid size-12 grid-cols-2 gap-1 rounded-xl bg-muted p-2">
                        <span
                            v-for="member in item.members.slice(0, 4)"
                            :key="member.id"
                            class="rounded-[3px]"
                            :class="member.color ? '' : 'bg-foreground/20'"
                            :style="member.color ? { background: `var(--note-label-${member.color})` } : undefined"
                        />
                    </span>
                    <span class="max-w-16 truncate text-[0.6875rem] font-medium text-muted-foreground">{{
                        item.name
                    }}</span>
                </button>
                <button
                    v-else
                    type="button"
                    class="flex w-16 shrink-0 snap-start flex-col items-center gap-1.5 rounded-xl py-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-95 transition-transform"
                    :aria-label="item.group.name.trim() || 'Untitled'"
                    :aria-current="item.group.id === activeGroupId ? 'true' : undefined"
                    data-testid="mobile-workspace-tile"
                    :data-group-id="item.group.id"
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

            <div v-if="saved.length > 0 && open.length > 0" class="flex shrink-0 items-start px-1 pt-2">
                <Separator orientation="vertical" class="h-10" />
            </div>

            <button
                v-for="group in open"
                :key="group.id"
                type="button"
                class="flex w-16 shrink-0 snap-start flex-col items-center gap-1.5 rounded-xl py-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-95 transition-transform"
                :aria-label="group.name.trim() || 'Untitled'"
                :aria-current="group.id === activeGroupId ? 'true' : undefined"
                data-testid="mobile-workspace-tile"
                :data-group-id="group.id"
                @click="pick(group.id)"
            >
                <WorkspaceTile :group="group" :current="group.id === activeGroupId" size="lg" />
                <span
                    class="max-w-16 truncate text-[0.6875rem]"
                    :class="
                        group.id === activeGroupId
                            ? 'font-semibold text-foreground'
                            : 'font-medium text-muted-foreground'
                    "
                >
                    {{ group.name.trim() || "Untitled" }}
                </span>
            </button>

            <button
                type="button"
                class="flex w-16 shrink-0 snap-start flex-col items-center gap-1.5 rounded-xl py-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-95 transition-transform"
                aria-label="New workspace"
                data-testid="mobile-new-workspace"
                @click="newWorkspace"
            >
                <WorkspaceTile size="lg" />
                <span class="text-[0.6875rem] font-medium text-muted-foreground">New</span>
            </button>
        </div>

        <Separator />

        <p class="px-4 pt-3 pb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase select-none">
            Open in {{ name }} · {{ flatTabs.length }}
        </p>
        <MobileTabList />
    </MobileScreen>
</template>
