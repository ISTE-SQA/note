<script setup lang="ts">
import DropLine from "@/components/DropLine.vue";
import IconPickerDialog from "@/components/IconPickerDialog.vue";
import ColorSwatches from "@/components/ColorSwatches.vue";
import { Label } from "@note/ui/label";
import type { LabelColor } from "@note/protocol";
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
import { Bookmark, CopyX, FolderMinus, ListX, Settings2, Trash2, X } from "@lucide/vue";
import { requestConfirmation } from "@/state/confirm";
import { vTooltip } from "@/state/tooltip";
import {
    activateViewGroup,
    activeGroupId,
    closeAllViewGroups,
    closeOtherViewGroups,
    closeViewGroup,
    deleteViewGroup,
    hasUnsavedLayout,
    isEmptyWorkspace,
    openGroups,
    saveWorkspace,
    setViewGroupFolder,
    updateViewGroupAppearance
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
import { cancelSpring, dropIndicator, leftElement, springLoaded } from "@/state/drag";
import type { ViewGroup } from "@note/protocol";
import { computed, ref } from "vue";

/**
 * The `gap-1` between two tiles in the rail's column (`SideRail.vue`), which the insertion line has to
 * be centred on: "before this tile" and "after the one above" are one place, and a line drawn against
 * a tile's own edge puts them 4px apart. See `DropLine`.
 */
const RAIL_GAP = 4;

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
 * The group's colour, as an inline `color`. A token per name per theme, so the one choice reads in
 * both.
 */
const tint = computed(() => (props.group.color ? { color: `var(--note-label-${props.group.color})` } : undefined));

/**
 * The current tile's highlight, in the group's own colour when it has one.
 *
 * It used to turn every current tile brand blue, so a red workspace became a blue one the moment it
 * was opened — and the colour was the thing that said which one it was. The tint is the same mix the
 * blue is (`bg-brand/20`, `/30` in dark), taken of the group's colour through `--tile-color`, which
 * keeps the class names literal so Tailwind emits them.
 */
const currentStyle = computed(() =>
    isCurrent.value && props.group.color ? { "--tile-color": `var(--note-label-${props.group.color})` } : undefined
);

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
const side = dropIndicator<RailDropSide | undefined>(undefined);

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

/**
 * Middle-click closes, which is the gesture every browser and every editor has taught the hand — and
 * on `mousedown` for the same reason the tab strip does it there: the default action of the middle
 * button is the autoscroll cursor, and it is armed before the click completes.
 *
 * Only an open workspace. A saved one that is closed is a layout waiting to be opened, and the button
 * that means "get rid of this" for it is Delete, which asks first.
 */
function onMiddleClick(event: MouseEvent): void {
    if (event.button === 1 && props.group.open) {
        event.preventDefault();
        close();
    }
}

/** Nothing to close beside this one, and the menu says so rather than doing nothing when picked. */
const others = computed(() => openGroups.value.filter((group) => group.id !== props.group.id).length);

function closeOthers(): void {
    void closeOtherViewGroups(props.group.id);
}

function closeAll(): void {
    void closeAllViewGroups();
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

// --- settings -----------------------------------------------------------------------------------

/**
 * Name, icon and colour, in one dialog.
 *
 * A dialog rather than the rail's own surface for the reason the rename always needed one: the rail
 * is one icon wide, and an `Input` in it would be about four characters of visible text, which is
 * not a rename, it is a guess. They are together because they are one question — what is this
 * workspace called and what does it look like — and were three menu entries and two dialogs.
 *
 * The icon grid stays a dialog of its own behind a button. Seventeen hundred icons is not a field.
 */
const settingsOpen = ref(false);
const draft = ref("");
const draftIcon = ref<string | null>(null);
const draftColor = ref<LabelColor | null>(null);
const pickingIcon = ref(false);

function openSettings(): void {
    draft.value = props.group.name;
    draftIcon.value = props.group.icon;
    draftColor.value = props.group.color;
    settingsOpen.value = true;
}

function commitSettings(): void {
    const name = draft.value.trim();
    settingsOpen.value = false;
    void updateViewGroupAppearance(props.group.id, {
        ...(name.length > 0 && name !== props.group.name && { name }),
        ...(draftIcon.value !== props.group.icon && { icon: draftIcon.value }),
        ...(draftColor.value !== props.group.color && { color: draftColor.value })
    });
}

function chooseIcon(name: string | null): void {
    draftIcon.value = name;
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
                        isCurrent && group.color
                            ? 'bg-[color-mix(in_oklab,var(--tile-color)_20%,transparent)] text-(--tile-color) dark:bg-[color-mix(in_oklab,var(--tile-color)_30%,transparent)]'
                            : isCurrent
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
                :style="currentStyle"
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
                @mousedown="onMiddleClick"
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
                    :gap="RAIL_GAP"
                />
                <!-- The colour rides on the glyph, or on the letter when there is no glyph — which
                     is the case it helps most, since every untitled-icon tile is otherwise grey. -->
                <component :is="icon" v-if="icon" class="size-5" :style="tint" />
                <span v-else aria-hidden="true" :style="tint">{{ initial }}</span>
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
            <ContextMenuItem @select="openSettings">
                <Settings2 class="size-4 text-muted-foreground" />
                Workspace settings…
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
            <!-- The two bulk closes act on what is **open**, which is the only thing "close" can mean:
                 a saved workspace that is shut is already in the state these leave things in. -->
            <ContextMenuItem :disabled="others === 0" @select="closeOthers">
                <CopyX class="size-4 text-muted-foreground" />
                Close others
            </ContextMenuItem>
            <ContextMenuItem :disabled="others === 0 && !group.open" @select="closeAll">
                <ListX class="size-4 text-muted-foreground" />
                Close all
            </ContextMenuItem>
        </ContextMenuContent>
    </ContextMenu>

    <Dialog v-model:open="settingsOpen">
        <DialogContent class="sm:max-w-sm" data-testid="rail-settings-dialog">
            <DialogHeader>
                <DialogTitle>Workspace settings</DialogTitle>
            </DialogHeader>

            <div class="flex flex-col gap-4">
                <div class="flex flex-col gap-2">
                    <Label for="workspace-name">Name</Label>
                    <Input
                        id="workspace-name"
                        v-model="draft"
                        autofocus
                        data-testid="rail-rename-input"
                        @keydown.enter.prevent="commitSettings"
                    />
                </div>

                <div class="flex flex-col gap-2">
                    <Label>Icon</Label>
                    <button
                        type="button"
                        class="flex w-fit items-center gap-2 rounded-md border px-3 py-2 text-sm hover:bg-accent"
                        data-testid="rail-settings-icon"
                        @click="pickingIcon = true"
                    >
                        <component
                            :is="resolveIcon(draftIcon)"
                            v-if="draftIcon"
                            class="size-4"
                            :style="draftColor ? { color: `var(--note-label-${draftColor})` } : undefined"
                        />
                        <span v-else class="text-muted-foreground">No icon</span>
                        <span v-if="draftIcon" class="text-muted-foreground">Change…</span>
                    </button>
                </div>

                <div class="flex flex-col gap-2">
                    <Label>Colour</Label>
                    <ColorSwatches :color="draftColor" @select="draftColor = $event" />
                </div>
            </div>

            <DialogFooter>
                <Button variant="ghost" @click="settingsOpen = false">Cancel</Button>
                <Button data-testid="rail-rename-save" @click="commitSettings">Save</Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>

    <IconPickerDialog v-model:open="pickingIcon" :icon="group.icon" :subject="displayName" @select="chooseIcon" />
</template>
