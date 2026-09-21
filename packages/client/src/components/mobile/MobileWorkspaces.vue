<script setup lang="ts">
import MobileScreen from "@/components/mobile/MobileScreen.vue";
import WorkspaceMenu from "@/components/mobile/WorkspaceMenu.vue";
import WorkspaceTile from "@/components/mobile/WorkspaceTile.vue";
import { ensureIcons } from "@/components/sidebar/icons";
import { tabCount } from "@/lib/layout-tree";
import {
    activateViewGroup,
    activeGroupId,
    isEmptyWorkspace,
    newWorkspacePage,
    openGroups,
    saveWorkspace,
    savedGroups
} from "@/state/layout";
import { useLongPressSort } from "@/lib/long-press-sort";
import { showScreen } from "@/state/mobile";
import { reorderGroups } from "@/state/workspace-order";
import { railItems } from "@/state/rail";
import type { ViewGroup } from "@note/protocol";
import { Button } from "@note/ui/button";
import { Bookmark, ChevronLeft, Folder, Plus } from "@lucide/vue";
import { computed, useTemplateRef } from "vue";

/**
 * Every workspace, as a list: pushed from "All" on the workspace screen, with a way back to it.
 *
 * Saved first, folders as headed groups, then the open ones that are not saved — which are the only
 * ones with a Save button on the row, because saving is the thing they are waiting for. Everything
 * else the rail's menu offers is behind each row's "…" (`WorkspaceMenu`).
 *
 * Picking a row switches to it and goes to the page, which shows the tab it had in front. A long press
 * lifts a row to reorder it within its half (`reorderGroups`): between two members of a folder it
 * joins the folder, anywhere else it is at the top level. There is no tab count in this header — the
 * screen is about every workspace, not the tabs of the one you are in.
 */
ensureIcons();

const saved = computed(() => railItems(savedGroups.value));
const unsaved = computed(() => openGroups.value.filter((group) => !group.pinned));

/** The saved half flat, in the order the rows are drawn: folder members where their box stands. */
const savedFlat = computed(() => saved.value.flatMap((item) => (item.kind === "folder" ? item.members : [item.group])));

const body = useTemplateRef<HTMLElement>("body");
useLongPressSort(body, {
    axis: "y",
    onMove: (group, from, to) => void reorderGroups(group === "saved" ? savedFlat.value : unsaved.value, from, to)
});

function describe(group: ViewGroup): string {
    const tabs = tabCount(group.layout);
    return tabs === 1 ? "1 tab" : `${tabs} tabs`;
}

async function pick(group: ViewGroup): Promise<void> {
    await activateViewGroup(group.id);
    showScreen("page");
}

function newWorkspace(): void {
    newWorkspacePage();
    showScreen("page");
}
</script>

<template>
    <MobileScreen title="Workspaces" :tabs="false" testid="mobile-workspaces-screen">
        <template #leading>
            <Button
                variant="ghost"
                size="icon"
                class="-mr-2 size-11 shrink-0"
                aria-label="Back"
                data-testid="mobile-back"
                @click="showScreen('workspace')"
            >
                <ChevronLeft class="size-6" />
            </Button>
        </template>
        <template #actions>
            <Button
                variant="ghost"
                size="icon"
                class="size-11 shrink-0"
                aria-label="New workspace"
                @click="newWorkspace"
            >
                <Plus class="size-5" />
            </Button>
        </template>

        <div ref="body">
            <template v-if="saved.length > 0">
                <p class="px-4 pt-2 pb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase select-none">
                    Saved
                </p>
                <ul>
                    <template
                        v-for="item in saved"
                        :key="item.kind === 'folder' ? `folder:${item.name}` : item.group.id"
                    >
                        <template v-if="item.kind === 'folder'">
                            <li
                                class="flex h-10 items-center gap-2 px-4 text-sm font-medium text-muted-foreground select-none"
                            >
                                <Folder class="size-4" />
                                {{ item.name }}
                            </li>
                            <li
                                v-for="member in item.members"
                                :key="member.id"
                                class="flex h-16 items-center bg-background pr-1 pl-8 select-none [-webkit-touch-callout:none]"
                                data-sort-group="saved"
                            >
                                <button
                                    type="button"
                                    class="flex h-full min-w-0 flex-1 items-center gap-3 rounded-lg text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:opacity-70"
                                    data-testid="mobile-workspace-row"
                                    :data-group-id="member.id"
                                    @click="pick(member)"
                                >
                                    <WorkspaceTile :group="member" :current="member.id === activeGroupId" />
                                    <span class="flex min-w-0 flex-col">
                                        <span class="truncate text-[0.9375rem] font-medium">{{
                                            member.name.trim() || "Untitled"
                                        }}</span>
                                        <span class="text-xs text-muted-foreground">{{ describe(member) }}</span>
                                    </span>
                                </button>
                                <WorkspaceMenu :group="member" />
                            </li>
                        </template>
                        <li
                            v-else
                            class="flex h-16 items-center bg-background pr-1 pl-4 select-none [-webkit-touch-callout:none]"
                            data-sort-group="saved"
                        >
                            <button
                                type="button"
                                class="flex h-full min-w-0 flex-1 items-center gap-3 rounded-lg text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:opacity-70"
                                data-testid="mobile-workspace-row"
                                :data-group-id="item.group.id"
                                @click="pick(item.group)"
                            >
                                <WorkspaceTile :group="item.group" :current="item.group.id === activeGroupId" />
                                <span class="flex min-w-0 flex-col">
                                    <span class="truncate text-[0.9375rem] font-medium">{{
                                        item.group.name.trim() || "Untitled"
                                    }}</span>
                                    <span class="text-xs text-muted-foreground">{{ describe(item.group) }}</span>
                                </span>
                            </button>
                            <WorkspaceMenu :group="item.group" />
                        </li>
                    </template>
                </ul>
            </template>

            <template v-if="unsaved.length > 0">
                <p class="px-4 pt-4 pb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase select-none">
                    Open, not saved
                </p>
                <ul>
                    <li
                        v-for="group in unsaved"
                        :key="group.id"
                        class="flex h-16 items-center bg-background pr-1 pl-4 select-none [-webkit-touch-callout:none]"
                        data-sort-group="open"
                    >
                        <button
                            type="button"
                            class="flex h-full min-w-0 flex-1 items-center gap-3 rounded-lg text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:opacity-70"
                            data-testid="mobile-workspace-row"
                            :data-group-id="group.id"
                            @click="pick(group)"
                        >
                            <WorkspaceTile :group="group" :current="group.id === activeGroupId" />
                            <span class="flex min-w-0 flex-col">
                                <span class="truncate text-[0.9375rem] font-medium">{{
                                    group.name.trim() || "Untitled"
                                }}</span>
                                <span class="text-xs text-muted-foreground">{{ describe(group) }}</span>
                            </span>
                        </button>
                        <Button
                            variant="ghost"
                            size="sm"
                            class="h-11 text-brand"
                            :disabled="isEmptyWorkspace(group)"
                            @click="saveWorkspace(group.id)"
                        >
                            <Bookmark />
                            Save
                        </Button>
                        <WorkspaceMenu :group="group" />
                    </li>
                </ul>
            </template>
        </div>

        <div class="px-4 pt-4 pb-6">
            <Button variant="secondary" class="h-12 w-full rounded-xl text-[0.9375rem]" @click="newWorkspace">
                <Plus />
                New workspace
            </Button>
        </div>
    </MobileScreen>
</template>
