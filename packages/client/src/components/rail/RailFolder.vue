<script setup lang="ts">
import RailDropGap from "@/components/rail/RailDropGap.vue";
import ViewGroupButton from "@/components/rail/ViewGroupButton.vue";
import { resolveIcon } from "@/components/sidebar/icons";
import { Button } from "@/components/ui/button";
import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuSeparator,
    ContextMenuTrigger
} from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { activeGroupId, renameViewGroupFolder, setViewGroupFolder } from "@/state/layout";
import { FOLDER_PREVIEW, folderOpen, openFolder, toggleFolder, type RailFolderItem } from "@/state/rail";
import { springLoaded, cancelSpring } from "@/state/drag";
import { vTooltip } from "@/state/tooltip";
import { FolderOpen, Pencil, Ungroup } from "@lucide/vue";
import { computed, ref } from "vue";

/**
 * A folder of view groups in the rail — Discord's server folders, and for the same reason: a rail is
 * one column, and past about eight workspaces the one you want is below the fold.
 *
 * Closed, it is a **quarter-size grid of what is inside**: up to four members, in the order they sit
 * in, so a folder is recognisable by its contents rather than by a name nobody can read at 40 pixels.
 * Open, the box stays where it is and its members are drawn underneath it in a tinted column, so the
 * rail never reorders itself around what somebody has just opened.
 */
const props = defineProps<{ folder: RailFolderItem }>();

const emit = defineEmits<{
    dropOn: [event: DragEvent];
    /** A drop between two members: the same reorder as the rail's own gaps, but inside this folder. */
    dropAt: [event: DragEvent, afterId: string | null];
}>();

const isOpen = computed(() => folderOpen(props.folder.name));
const preview = computed(() => props.folder.members.slice(0, FOLDER_PREVIEW));
const holdsActive = computed(() => props.folder.members.some((group) => group.id === activeGroupId.value));

/** A member's tile at quarter size: its icon, or the first letter of its name, exactly as the tile does. */
function markOf(group: { icon: string | null; name: string }) {
    return group.icon ? resolveIcon(group.icon) : undefined;
}

function initialOf(group: { name: string }): string {
    return [...(group.name.trim() || "Untitled")][0]?.toUpperCase() ?? "?";
}

/**
 * Resting a drag over a closed folder opens it, so a workspace can be dropped *into* a box without
 * putting down what you are carrying first — the same rule the sidebar's rows and the tab strip
 * follow. Dropping *on* the closed box is still "put it in here", which is what the parent does with
 * the event; this only reveals what is inside.
 */
function onDragOver(event: DragEvent): void {
    emit("dropOn", event);
    if (!isOpen.value) {
        springLoaded(`folder:${props.folder.name}`, () => openFolder(props.folder.name));
    }
}

function onDragLeave(): void {
    cancelSpring(`folder:${props.folder.name}`);
}

// --- renaming, and taking a folder apart ----------------------------------------------------------

const renaming = ref(false);
const draft = ref("");

function startRename(): void {
    draft.value = props.folder.name;
    renaming.value = true;
}

function commitRename(): void {
    const name = draft.value.trim();
    renaming.value = false;
    if (name.length > 0 && name !== props.folder.name) {
        void renameViewGroupFolder(props.folder.name, name);
    }
}

/** Taking the box away rather than what is in it: every member comes out, in the place it already had. */
function unfold(): void {
    for (const group of props.folder.members) {
        void setViewGroupFolder(group.id, null);
    }
}
</script>

<template>
    <div class="flex w-full flex-col items-center" data-testid="rail-folder" :data-folder="folder.name">
        <ContextMenu>
            <ContextMenuTrigger as-child>
                <button
                    v-tooltip:right="folder.name"
                    type="button"
                    :class="
                        cn(
                            'flex size-10 shrink-0 items-center justify-center rounded-lg p-1',
                            'transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                            isOpen
                                ? 'bg-accent/60 text-accent-foreground'
                                : holdsActive
                                  ? 'bg-brand/20 text-brand dark:bg-brand/30'
                                  : 'bg-muted text-foreground/70 hover:bg-accent hover:text-accent-foreground'
                        )
                    "
                    :aria-label="`${folder.name} folder, ${folder.members.length} layouts`"
                    :aria-expanded="isOpen"
                    data-testid="rail-folder-button"
                    @click="toggleFolder(folder.name)"
                    @dragover="onDragOver"
                    @dragleave="onDragLeave"
                    @drop="emit('dropOn', $event)"
                >
                    <!-- Open, the box says so with one glyph: the grid below it is the contents now. -->
                    <FolderOpen v-if="isOpen" class="size-5" />
                    <span v-else class="grid size-full grid-cols-2 grid-rows-2 gap-0.5" aria-hidden="true">
                        <span
                            v-for="member in preview"
                            :key="member.id"
                            class="flex items-center justify-center rounded-[3px] bg-background/70 text-[0.5rem] leading-none font-semibold"
                        >
                            <component :is="markOf(member)" v-if="markOf(member)" class="size-2.5" />
                            <template v-else>{{ initialOf(member) }}</template>
                        </span>
                    </span>
                </button>
            </ContextMenuTrigger>

            <ContextMenuContent class="w-56">
                <ContextMenuItem @select="startRename">
                    <Pencil class="size-4 text-muted-foreground" />
                    Rename folder…
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem @select="unfold">
                    <Ungroup class="size-4 text-muted-foreground" />
                    Take out of the folder
                </ContextMenuItem>
            </ContextMenuContent>
        </ContextMenu>

        <!--
            The members, in a tinted column under the box, so that an open folder reads as one thing
            with an inside rather than as tiles that happen to be adjacent.
        -->
        <div
            v-if="isOpen"
            class="mt-1 flex w-9 flex-col items-center gap-1 rounded-lg bg-muted/60 py-1"
            data-testid="rail-folder-members"
        >
            <RailDropGap :after-id="null" @drop-here="emit('dropAt', $event, null)" />
            <template v-for="group in folder.members" :key="group.id">
                <ViewGroupButton :group="group" class="size-8" @drop-on="emit('dropOn', $event)" />
                <RailDropGap :after-id="group.id" @drop-here="emit('dropAt', $event, group.id)" />
            </template>
        </div>
    </div>

    <Dialog v-model:open="renaming">
        <DialogContent class="sm:max-w-sm" data-testid="rail-folder-rename-dialog">
            <DialogHeader>
                <DialogTitle>Rename folder</DialogTitle>
            </DialogHeader>
            <Input
                v-model="draft"
                aria-label="Folder name"
                autofocus
                data-testid="rail-folder-rename-input"
                @keydown.enter.prevent="commitRename"
            />
            <DialogFooter>
                <Button variant="ghost" @click="renaming = false">Cancel</Button>
                <Button data-testid="rail-folder-rename-save" @click="commitRename">Rename</Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>
</template>
