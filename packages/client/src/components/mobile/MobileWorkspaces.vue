<script setup lang="ts">
import MobileScreen from "@/components/mobile/MobileScreen.vue";
import WorkspaceMenu from "@/components/mobile/WorkspaceMenu.vue";
import WorkspaceTile from "@/components/mobile/WorkspaceTile.vue";
import { ensureIcons } from "@/components/sidebar/icons";
import { useLongPressSort } from "@/lib/long-press-sort";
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
import { showScreen } from "@/state/mobile";
import { railItems } from "@/state/rail";
import { dropOnGroup, reorderGroups } from "@/state/workspace-order";
import type { ViewGroup } from "@note/protocol";
import { Button } from "@note/ui/button";
import { ArrowLeft, Bookmark, Folder, Plus } from "@lucide/vue";
import { computed, useTemplateRef } from "vue";

/**
 * Every workspace, as a list: pushed from "All" on the workspace screen, with a way back to it.
 *
 * Saved first, then the open ones that are not saved — which are the only rows with a Save button,
 * because saving is the thing they are waiting for. In either half a folder is a heading with its
 * members under it: a folder is a name on the workspace, saved or not. Everything else the rail's menu
 * offers is behind each row's "…" (`WorkspaceMenu`).
 *
 * Picking a row switches to it and goes to the page, which shows the tab it had in front. A long press
 * lifts a row to reorder it within its half (`reorderGroups`): between two members of a folder it
 * joins the folder, anywhere else it is at the top level. Let go over the middle of another row and the
 * two share a folder (`dropOnGroup`).
 */
ensureIcons();

const sections = computed(() => [
    { key: "saved", title: "Saved", items: railItems(savedGroups.value) },
    { key: "open", title: "Open, not saved", items: railItems(openGroups.value.filter((group) => !group.pinned)) }
]);

/** A half flat, in the order its rows are drawn: folder members where their heading stands. */
function flat(key: string): ViewGroup[] {
    const items = sections.value.find((section) => section.key === key)?.items ?? [];
    return items.flatMap((item) => (item.kind === "folder" ? item.members : [item.group]));
}

/** One row per workspace, with the folder it is drawn under, for the template's single loop. */
const rows = computed(() =>
    sections.value.map((section) => ({
        ...section,
        rows: section.items.flatMap((item) =>
            item.kind === "folder"
                ? [
                      { kind: "heading" as const, key: `folder:${item.name}`, name: item.name },
                      ...item.members.map((group) => ({ kind: "group" as const, key: group.id, group, nested: true }))
                  ]
                : [{ kind: "group" as const, key: item.group.id, group: item.group, nested: false }]
        )
    }))
);

const body = useTemplateRef<HTMLElement>("body");
useLongPressSort(body, {
    axis: "y",
    onMove: (group, from, to) => void reorderGroups(flat(group), from, to),
    onDropOn: (group, from, target) => void dropOnGroup(flat(group), from, target)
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
    <MobileScreen title="Workspaces" testid="mobile-workspaces-screen">
        <template #leading>
            <Button
                variant="ghost"
                size="icon"
                class="size-8 shrink-0 text-muted-foreground"
                aria-label="Back to the workspace"
                data-tip="Back to the workspace"
                data-testid="mobile-back"
                @click="showScreen('workspace')"
            >
                <ArrowLeft class="size-4" />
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
            <template v-for="section in rows" :key="section.key">
                <template v-if="section.rows.length > 0">
                    <p
                        class="px-4 pt-3 pb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase select-none"
                    >
                        {{ section.title }}
                    </p>
                    <ul>
                        <template v-for="row in section.rows" :key="row.key">
                            <li
                                v-if="row.kind === 'heading'"
                                class="flex h-10 items-center gap-2 px-4 text-sm font-medium text-muted-foreground select-none"
                                data-testid="mobile-folder-heading"
                            >
                                <Folder class="size-4" />
                                {{ row.name }}
                            </li>
                            <li
                                v-else
                                class="flex h-16 items-center rounded-xl bg-background pr-1 select-none [-webkit-touch-callout:none] data-[sort-target]:bg-brand/15 data-[sort-target]:ring-2 data-[sort-target]:ring-brand data-[sort-target]:ring-inset"
                                :class="row.nested ? 'pl-8' : 'pl-4'"
                                :data-sort-group="section.key"
                            >
                                <button
                                    type="button"
                                    class="flex h-full min-w-0 flex-1 items-center gap-3 rounded-lg text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:opacity-70"
                                    data-testid="mobile-workspace-row"
                                    :data-group-id="row.group.id"
                                    @click="pick(row.group)"
                                >
                                    <WorkspaceTile :group="row.group" :current="row.group.id === activeGroupId" />
                                    <span class="flex min-w-0 flex-col">
                                        <span class="truncate text-[0.9375rem] font-medium">
                                            {{ row.group.name.trim() || "Untitled" }}
                                        </span>
                                        <span class="text-xs text-muted-foreground">{{ describe(row.group) }}</span>
                                    </span>
                                </button>
                                <Button
                                    v-if="section.key === 'open'"
                                    variant="ghost"
                                    size="sm"
                                    class="h-11 text-brand"
                                    :disabled="isEmptyWorkspace(row.group)"
                                    @click="saveWorkspace(row.group.id)"
                                >
                                    <Bookmark />
                                    Save
                                </Button>
                                <WorkspaceMenu :group="row.group" />
                            </li>
                        </template>
                    </ul>
                </template>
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
