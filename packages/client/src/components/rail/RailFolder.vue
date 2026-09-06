<script setup lang="ts">
import DropLine from "@/components/DropLine.vue";
import ViewGroupButton from "@/components/rail/ViewGroupButton.vue";
import { resolveIcon } from "@/components/sidebar/icons";
import { Button } from "@note/ui/button";
import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuSeparator,
    ContextMenuTrigger
} from "@note/ui/context-menu";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { Input } from "@note/ui/input";
import { cn } from "@note/ui/lib/utils";
import { activeGroupId, renameViewGroupFolder, setViewGroupFolder } from "@/state/layout";
import {
    FOLDER_PREVIEW,
    folderOpen,
    isGroupDrag,
    openFolder,
    railAccepts,
    railSideAt,
    toggleFolder,
    type RailDropSide,
    type RailFolderItem
} from "@/state/rail";
import { springLoaded, cancelSpring, dropIndicator, leftElement } from "@/state/drag";
import { vTooltip } from "@/state/tooltip";
import { FolderOpen, Pencil, Ungroup } from "@lucide/vue";
import { computed, ref } from "vue";

/**
 * The `gap-1` between two tiles in the rail's column (`SideRail.vue`), which the insertion line has to
 * be centred on: "before this tile" and "after the one above" are one place, and a line drawn against
 * a tile's own edge puts them 4px apart. See `DropLine`.
 */
const RAIL_GAP = 4;

/**
 * A folder of view groups in the rail — Discord's server folders, and for the same reason: a rail is
 * one column, and past about eight workspaces the one you want is below the fold.
 *
 * Closed, it is a **quarter-size grid of what is inside**: up to four members, in the order they sit
 * in, so a folder is recognisable by its contents rather than by a name nobody can read at 40 pixels.
 *
 * Open, it is **the same box, taller**. The plate the closed folder is drawn on simply extends down
 * behind its members, so an open folder is one object with things inside it rather than a tile with a
 * separate tinted column underneath — which is what it looked like, and read as two controls that had
 * drifted apart. The box is wider than a workspace tile for the same reason: what makes a container
 * look like a container is that the things in it are inside its edges.
 */
const props = defineProps<{ folder: RailFolderItem }>();

const emit = defineEmits<{
    /** The folder itself was dropped on: beside it, which reorders, or on it, which puts the tile in. */
    dropAt: [event: DragEvent, side: RailDropSide];
    /** A drop between two members: the same reorder as the rail's own, but inside this folder. */
    dropInside: [event: DragEvent, afterId: string | null];
}>();

const isOpen = computed(() => folderOpen(props.folder.name));

/**
 * Which half of the rail this box is in, which is the half its members are in: `railItems` is run over
 * each section separately, so a name carried by both a saved and an unsaved workspace is drawn as two
 * boxes, and each of them only takes its own kind.
 */
const saved = computed(() => props.folder.members[0]?.pinned ?? false);
const accepts = computed(() => railAccepts(saved.value));
const preview = computed(() => props.folder.members.slice(0, FOLDER_PREVIEW));
const holdsActive = computed(() => props.folder.members.some((group) => group.id === activeGroupId.value));

/** A member's tile at quarter size: its icon, or the first letter of its name, exactly as the tile does. */
function markOf(group: { icon: string | null; name: string }) {
    return group.icon ? resolveIcon(group.icon) : undefined;
}

function initialOf(group: { name: string }): string {
    return [...(group.name.trim() || "Untitled")][0]?.toUpperCase() ?? "?";
}

// --- drops on the box itself ---------------------------------------------------------------------

/** Where a drop on the folder's own tile would land, and therefore what to draw. */
const side = dropIndicator<RailDropSide | undefined>(undefined);

/**
 * Resting a drag over a closed folder opens it, so a workspace can be dropped *into* a box without
 * putting down what you are carrying first — the same rule the sidebar's rows and the tab strip
 * follow. Dropping *on* the closed box is still "put it in here"; this only reveals what is inside.
 */
function onDragOver(event: DragEvent): void {
    if (!isGroupDrag(event) || !accepts.value) {
        return;
    }
    side.value = railSideAt(event);
    // `dragenter` as well as `dragover`, and cancelled every time: an uncancelled enter leaves the
    // browser showing "no drop" until the next move event arrives, which is the flicker.
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
    }
    if (!isOpen.value) {
        springLoaded(`folder:${props.folder.name}`, () => openFolder(props.folder.name));
    }
}

/** As on a tile: `dragleave` fires on the way onto the folder's own glyph, and that is not leaving. */
function onDragLeave(event: DragEvent): void {
    if (!leftElement(event)) {
        return;
    }
    side.value = undefined;
    cancelSpring(`folder:${props.folder.name}`);
}

function onDrop(event: DragEvent): void {
    const where = side.value ?? railSideAt(event);
    side.value = undefined;
    if (isGroupDrag(event) && accepts.value) {
        emit("dropAt", event, where);
    }
}

// --- drops among the members ---------------------------------------------------------------------

/**
 * A member tile answers with "above me" or "below me"; which id that is *after* is this list's
 * business, so the arithmetic is here and the parent is handed the same `afterId` the rail's own
 * reorder takes.
 */
function onMemberDrop(event: DragEvent, where: RailDropSide, index: number): void {
    const members = props.folder.members;
    const afterId = where === "before" ? (members[index - 1]?.id ?? null) : (members[index]?.id ?? null);
    emit("dropInside", event, afterId);
}

/** The box's own space below the last member: a drop there joins the folder at the end. */
function onInsideDragOver(event: DragEvent): void {
    if (!isGroupDrag(event) || !accepts.value) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
    }
}

function onInsideDrop(event: DragEvent): void {
    if (isGroupDrag(event) && accepts.value) {
        emit("dropInside", event, props.folder.members.at(-1)?.id ?? null);
    }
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
    <!--
        One box, open or closed. Closed it is a plate the size of a tile plus its own padding; open,
        the same plate carries the members inside it.
    -->
    <div
        :class="
            cn(
                'flex w-11 flex-col items-center gap-1 rounded-xl p-1 transition-colors',
                isOpen ? 'bg-muted' : holdsActive ? 'bg-brand/15 dark:bg-brand/25' : 'bg-muted/70'
            )
        "
        data-testid="rail-folder"
        :data-folder="folder.name"
        :data-open="isOpen || undefined"
        @dragover="onInsideDragOver"
        @dragenter="onInsideDragOver"
        @drop="onInsideDrop"
    >
        <ContextMenu>
            <ContextMenuTrigger as-child>
                <button
                    v-tooltip:right="folder.name"
                    type="button"
                    :class="
                        cn(
                            'relative flex size-9 shrink-0 items-center justify-center rounded-lg p-0.5',
                            'transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                            isOpen
                                ? 'text-foreground/80 hover:bg-accent hover:text-accent-foreground'
                                : holdsActive
                                  ? 'text-brand'
                                  : 'text-foreground/70 hover:bg-accent hover:text-accent-foreground',
                            side === 'on' && 'ring-2 ring-brand'
                        )
                    "
                    :aria-label="`${folder.name} folder, ${folder.members.length} workspaces`"
                    :aria-expanded="isOpen"
                    data-testid="rail-folder-button"
                    :data-drop-side="side"
                    @click="toggleFolder(folder.name)"
                    @dragenter="onDragOver"
                    @dragover="onDragOver"
                    @dragleave="onDragLeave"
                    @drop="onDrop"
                >
                    <DropLine
                        v-if="side === 'before' || side === 'after'"
                        orientation="horizontal"
                        :side="side === 'before' ? 'start' : 'end'"
                        :gap="RAIL_GAP"
                    />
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

        <template v-if="isOpen">
            <ViewGroupButton
                v-for="(group, index) in folder.members"
                :key="group.id"
                :group="group"
                folded
                @drop-at="(event, where) => onMemberDrop(event, where, index)"
            />
        </template>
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
