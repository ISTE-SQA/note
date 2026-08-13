<script setup lang="ts">
import DropLine from "@/components/DropLine.vue";
import IconPickerDialog from "@/components/rail/IconPickerDialog.vue";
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
import { Bookmark, FolderMinus, Pencil, Shapes, Trash2, X } from "@lucide/vue";
import { requestConfirmation } from "@/state/confirm";
import { vTooltip } from "@/state/tooltip";
import {
    activateViewGroup,
    activeGroupId,
    closeViewGroup,
    deleteViewGroup,
    hasUnsavedLayout,
    isEmptyWorkspace,
    renameViewGroup,
    saveWorkspace,
    setViewGroupFolder,
    setViewGroupIcon
} from "@/state/layout";
import {
    beginGroupDrag,
    draggingGroupId,
    endGroupDrag,
    isGroupDrag,
    railAccepts,
    railSideAt,
    type RailDropSide
} from "@/state/rail";
import { cancelSpring, leftElement, springLoaded } from "@/state/drag";
import type { ViewGroup } from "@note/protocol";
import { computed, ref } from "vue";

/**
 * One view group on the side rail (Note.md §6.1).
 *
 * The spec asks for two highlights, not one: the **current** group — the one whose layout is on screen
 * — wears the brand colour, and a group that is merely **open** is marked more quietly with the
 * neutral accent. Colour is the whole of the difference: no outline, no border. Both states are a
 * tint rather than a fill, because at this size a filled tile reads as a button that wants pressing
 * and what it has to say is "you are here". A pinned
 * group that is closed is neither, and is rendered as a plain tile: it is a saved layout waiting to be
 * opened, and dressing it like an open one would make the rail unreadable.
 */
const props = defineProps<{
    group: ViewGroup;
    /**
     * Drawn inside an open folder, where there is no folder to make: a tile there offers only the two
     * insertion points, and its whole height is split between them.
     */
    folded?: boolean;
}>();

const isCurrent = computed(() => activeGroupId.value === props.group.id);
const displayName = computed(() => props.group.name.trim() || "Untitled");

/**
 * The icon, or the first letter of the name. A letter beats a generic fallback glyph here: every
 * untitled-icon group would otherwise be the same tile, and the rail's whole job is telling them apart.
 */
const icon = computed(() => (props.group.icon ? resolveIcon(props.group.icon) : undefined));
const initial = computed(() => [...displayName.value][0]?.toUpperCase() ?? "?");

/**
 * Named in the accessible label and exposed as `data-group-state` for the end-to-end tests — not as
 * `data-state`, which the context menu trigger already owns on this element.
 */
const stateLabel = computed(() => {
    if (isCurrent.value) {
        return "current";
    }
    return props.group.open ? "open" : "saved";
});

function activate(): void {
    void activateViewGroup(props.group.id);
}

// --- dragging, and being dragged onto ------------------------------------------------------------

const emit = defineEmits<{
    /** A tile was dropped on this one: above it, below it, or on it — which means "put these together". */
    dropAt: [event: DragEvent, side: RailDropSide];
}>();

/** Set while this tile is the one being carried, so the rail can grey it out where it came from. */
const lifted = computed(() => draggingGroupId.value === props.group.id);

/** Where a drop would land while the pointer is here, and therefore which line to draw. */
const side = ref<RailDropSide | undefined>(undefined);

function onDragStart(event: DragEvent): void {
    beginGroupDrag(event, props.group);
}

/**
 * Where the pointer is, as one of the three things a drop here can mean — or nothing, over the tile
 * being carried, which cannot be dropped on itself.
 */
function sideAt(event: DragEvent): RailDropSide | undefined {
    if (lifted.value || !railAccepts(props.group.pinned)) {
        return undefined;
    }
    return railSideAt(event, { middle: !props.folded });
}

/**
 * Resting a *container* on a workspace switches to it, so something can be carried from one workspace
 * into another: pick up a row in the sidebar, hover the tile, the layout underneath changes, drop it in
 * a pane. Resting a *workspace* here does not — that gesture means "put these two in a folder", and
 * switching would take the tile out from under the pointer.
 */
function onDragOver(event: DragEvent): void {
    if (!isGroupDrag(event)) {
        if (!isCurrent.value) {
            springLoaded(`group:${props.group.id}`, activate);
        }
        return;
    }
    const where = sideAt(event);
    side.value = where;
    if (!where) {
        return;
    }
    // Both, and on every move: a `dragenter` that is not cancelled makes the browser treat this
    // element as no-drop until the next `dragover` lands, which is the flicker.
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
    }
}

/**
 * Only when the pointer has actually left the tile — `dragleave` is `mouseout`, so it fires on the way
 * onto this tile's *own* icon, its initial, its unsaved dot.
 *
 * That is the whole of the flicker when one workspace is held over another. The middle of a tile means
 * "put these two in a folder" and says so with a ring, and the middle of a tile is exactly where the
 * icon is: crossing onto it fired a leave that cleared the ring, and the next `dragover` — a frame or
 * three later, or not until the pointer moved again — put it back. The ring blinked on and off while
 * the pointer sat still in the one place where it means something.
 */
function onDragLeave(event: DragEvent): void {
    if (!leftElement(event)) {
        return;
    }
    side.value = undefined;
    cancelSpring(`group:${props.group.id}`);
}

function onDrop(event: DragEvent): void {
    const where = side.value ?? sideAt(event);
    side.value = undefined;
    if (isGroupDrag(event) && where) {
        emit("dropAt", event, where);
    }
}

function leaveFolder(): void {
    void setViewGroupFolder(props.group.id, null);
}

// --- context menu -------------------------------------------------------------------------------

/**
 * "Save workspace" — the only thing that writes this arrangement to the account.
 *
 * Always offered for a workspace with something in it, pinned or not: a saved workspace no longer
 * saves itself as you work, so this is how the panes you have arranged become the ones you come back
 * to. An empty one has nothing to save.
 */
const empty = computed(() => isEmptyWorkspace(props.group));
const unsaved = computed(() => hasUnsavedLayout(props.group.id));

function save(): void {
    void saveWorkspace(props.group.id);
}

function close(): void {
    void closeViewGroup(props.group.id);
}

async function remove(): Promise<void> {
    const confirmed = await requestConfirmation(`Delete “${displayName.value}”?`, {
        description: "The workspace and its layout are removed. The containers in its tabs are untouched.",
        confirmLabel: "Delete"
    });
    if (confirmed) {
        await deleteViewGroup(props.group.id);
    }
}

// --- rename -------------------------------------------------------------------------------------

/**
 * A dialog rather than the sidebar's inline box. The rail is one icon wide; an `Input` in it would be
 * about four characters of visible text, which is not a rename, it is a guess.
 */
const renaming = ref(false);
const draft = ref("");

function startRename(): void {
    draft.value = props.group.name;
    renaming.value = true;
}

function commitRename(): void {
    const name = draft.value.trim();
    renaming.value = false;
    if (name.length > 0 && name !== props.group.name) {
        void renameViewGroup(props.group.id, name);
    }
}

// --- icon ---------------------------------------------------------------------------------------

const pickingIcon = ref(false);

function chooseIcon(name: string | null): void {
    void setViewGroupIcon(props.group.id, name);
}
</script>

<template>
    <ContextMenu>
        <!--
            The label is the directive rather than reka's tooltip, because this button is already a
            context menu's `as-child` trigger and two of those on one element is one too many: nested,
            the menu lost the pointer position it anchors to and opened 350 pixels above the window.
            Same label, same delay, one component writing to the element.
        -->
        <ContextMenuTrigger as-child>
            <button
                v-tooltip:right="displayName"
                type="button"
                :class="
                    cn(
                        'relative flex size-9 shrink-0 items-center justify-center rounded-lg text-sm font-medium',
                        'transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                        isCurrent
                            ? 'bg-brand/20 text-brand dark:bg-brand/30'
                            : group.open
                              ? 'bg-accent text-accent-foreground'
                              : 'text-foreground/70 hover:bg-accent hover:text-accent-foreground',
                        lifted && 'opacity-40',
                        // Dropped *on* rather than beside: these two become a folder, and the tile says
                        // so before the mouse comes up.
                        side === 'on' && 'ring-2 ring-brand'
                    )
                "
                :aria-label="`${displayName} (${stateLabel})`"
                :aria-current="isCurrent ? 'true' : undefined"
                data-testid="rail-view-group"
                :data-group-id="group.id"
                :data-group-state="stateLabel"
                :data-pinned="group.pinned || undefined"
                :data-lifted="lifted || undefined"
                :data-drop-side="side"
                draggable="true"
                @click="activate"
                @dragstart="onDragStart"
                @dragend="endGroupDrag"
                @dragenter="onDragOver"
                @dragover="onDragOver"
                @dragleave="onDragLeave"
                @drop="onDrop"
            >
                <DropLine
                    v-if="side === 'before' || side === 'after'"
                    orientation="horizontal"
                    :side="side === 'before' ? 'start' : 'end'"
                />
                <component :is="icon" v-if="icon" class="size-5" />
                <span v-else aria-hidden="true">{{ initial }}</span>
                <!-- Something arranged here that the account has not been told about. A dot rather
                     than a word, in the corner, for the same reason an editor puts one on a tab. -->
                <span
                    v-if="unsaved"
                    class="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-muted-foreground"
                    aria-hidden="true"
                    data-testid="rail-unsaved-dot"
                />
            </button>
        </ContextMenuTrigger>

        <ContextMenuContent class="w-56">
            <!-- "Save workspace", not "Pin": pinning is what the code calls it, and what the person
                 doing it means is that this arrangement should be kept. -->
            <ContextMenuItem :disabled="empty" @select="save">
                <Bookmark class="size-4 text-muted-foreground" />
                Save workspace
            </ContextMenuItem>
            <ContextMenuItem @select="startRename">
                <Pencil class="size-4 text-muted-foreground" />
                Rename…
            </ContextMenuItem>
            <ContextMenuItem @select="pickingIcon = true">
                <Shapes class="size-4 text-muted-foreground" />
                Change icon…
            </ContextMenuItem>
            <ContextMenuItem v-if="group.folder" @select="leaveFolder">
                <FolderMinus class="size-4 text-muted-foreground" />
                Take out of “{{ group.folder }}”
            </ContextMenuItem>
            <ContextMenuSeparator />
            <!-- Only a saved workspace can be deleted: an unpinned one exists nowhere but this
                 browser, and closing it *is* deleting it. Two words for one action, one of which
                 sounds worse than the other, is a menu asking to be misread. -->
            <ContextMenuItem v-if="group.pinned" variant="destructive" @select="remove">
                <Trash2 class="size-4" />
                Delete
            </ContextMenuItem>
            <ContextMenuItem :disabled="!group.open" @select="close">
                <X class="size-4 text-muted-foreground" />
                Close
            </ContextMenuItem>
        </ContextMenuContent>
    </ContextMenu>

    <Dialog v-model:open="renaming">
        <DialogContent class="sm:max-w-sm" data-testid="rail-rename-dialog">
            <DialogHeader>
                <DialogTitle>Rename workspace</DialogTitle>
            </DialogHeader>
            <Input
                v-model="draft"
                aria-label="Workspace name"
                autofocus
                data-testid="rail-rename-input"
                @keydown.enter.prevent="commitRename"
            />
            <DialogFooter>
                <Button variant="ghost" @click="renaming = false">Cancel</Button>
                <Button data-testid="rail-rename-save" @click="commitRename">Rename</Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>

    <IconPickerDialog v-model:open="pickingIcon" :icon="group.icon" :group-name="displayName" @select="chooseIcon" />
</template>
