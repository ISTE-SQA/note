<script setup lang="ts">
import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuSeparator,
    ContextMenuSub,
    ContextMenuSubContent,
    ContextMenuSubTrigger,
    ContextMenuTrigger
} from "@/components/ui/context-menu";
import { vTooltip } from "@/state/tooltip";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import type { ContainerTypeDescriptor } from "@/lib/api";
import { isStructural } from "@/state/container-types";
import {
    childrenOf,
    containersById,
    expanded,
    isExpandable,
    loadingChildren,
    move as moveContainer,
    remove as removeContainer,
    rename as renameContainer,
    select,
    selectedContainerId,
    toggleExpanded
} from "@/state/containers";
import { openContainer } from "@/components/search/navigate";
import { wouldCreateCycle } from "@note/container-model";
import { permissionAtLeast, type Container } from "@note/protocol";
import { ChevronRight, Loader2, Pencil, Plus, Trash2 } from "@lucide/vue";
import { computed, nextTick, ref, watch, type ComponentPublicInstance } from "vue";
import { creatableTypes, createInto } from "./create";
import { resolveIcon } from "./icons";
import {
    clearRenameRequest,
    containerDragType,
    draggingId,
    pointerLeftRecently,
    renameRequestId,
    type DropPosition
} from "./state";
import { carriesExternalFiles, uploadFilesInto } from "./uploads";

/**
 * One row of the hierarchical sidebar, recursive in its own children (Note.md §6.2).
 *
 * The dual behaviour is the part that is easy to get wrong: **the chevron expands, clicking anywhere
 * else opens the container** — unless the row *is* a place rather than a thing, in which case the two
 * gestures are the same one. See {@link open}.
 */
const props = defineProps<{ container: Container; depth: number }>();

const isOpen = computed(() => expanded.has(props.container.id));
const children = computed(() => childrenOf(props.container.id));
const childrenPending = computed(() => loadingChildren.has(props.container.id));
const expandable = computed(() => isExpandable(props.container));
const isSelected = computed(() => selectedContainerId.value === props.container.id);
const canEdit = computed(() => permissionAtLeast(props.container.permission, "edit"));
const icon = computed(() => resolveIcon(props.container.icon));
const isDragging = computed(() => draggingId.value === props.container.id);

/**
 * A container that is pure structure — a directory, and anything else a plugin declares that way. It
 * holds things and has nothing of its own to show, so there is no view to open and no tab to put it
 * in; the row is a place in the tree rather than a document.
 */
const structural = computed(() => isStructural(props.container.type));

// --- opening and expanding --------------------------------------------------------------------

function open(): void {
    if (renaming.value) {
        return;
    }
    if (structural.value) {
        // Expand, do not open. Clicking a folder to be shown an empty pane titled after the folder is
        // the tree repeating itself in a worse place; the contents are already one chevron away, and
        // making the whole row that chevron is what "the top level is a directory" means further down.
        select(props.container.id);
        toggleExpanded(props.container.id);
        return;
    }
    // A **preview** tab (§6.3): clicking down the tree is how a person looks for something, and it
    // must not leave twenty tabs behind. The tab becomes permanent when it is edited, double-clicked
    // or dragged — the VS Code rule.
    void openContainer(props.container.id, { preview: true });
}

/**
 * Double-click keeps the container open for good — the other half of the VS Code rule above, and the
 * reason renaming is not on this gesture. A tree where double-clicking renames is a tree where the
 * ordinary way to open something puts you in an edit box you did not ask for; rename lives on the
 * context menu, where a destructive-ish action belongs.
 */
function openPermanently(): void {
    if (renaming.value || structural.value) {
        return;
    }
    void openContainer(props.container.id);
}

function toggle(): void {
    toggleExpanded(props.container.id);
}

// --- inline rename ----------------------------------------------------------------------------

const renaming = ref(false);
const draft = ref("");
const inputRef = ref<ComponentPublicInstance | null>(null);

async function startRename(): Promise<void> {
    if (!canEdit.value) {
        return;
    }
    draft.value = props.container.title;
    renaming.value = true;
    await nextTick();
    // The context menu moves focus as it unmounts, a frame after the select handler runs. Suppressing
    // that (see `onCloseAutoFocus`) is not enough on its own — the caret has to be placed after the
    // menu has finished tearing down, or the box is focused and then immediately blurred.
    await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    if (!renaming.value) {
        return;
    }
    const element = inputRef.value?.$el as HTMLInputElement | undefined;
    element?.focus();
    element?.select();
}

function commitRename(): void {
    if (!renaming.value) {
        return;
    }
    renaming.value = false;
    const title = draft.value.trim();
    if (title.length > 0) {
        void renameContainer(props.container.id, title);
    }
}

/**
 * Leaving the box commits — but only when it was the *user* who left it.
 *
 * A row is a live thing: a sibling arrives, a listing refreshes, the level re-sorts, and Vue moves
 * this node in the DOM. Moving a node blurs whatever was focused inside it, with no new focus target
 * and no gesture behind it. Treating that as "done typing" is what made a container created from the
 * sidebar keep the placeholder name: you were three letters in when a `containerChanged` frame
 * arrived, and the box committed "New document" and vanished.
 *
 * So a blur with nowhere to go and no recent click is read as the DOM moving, and the caret is taken
 * back. Clicking somewhere unfocusable — the empty space below the tree — also lands here with no
 * `relatedTarget`, which is why the click itself is what is checked rather than the target.
 */
function onBlur(event: FocusEvent): void {
    const element = inputRef.value?.$el as HTMLInputElement | undefined;
    const userLeft = event.relatedTarget !== null || pointerLeftRecently();
    if (!userLeft && renaming.value && element?.isConnected) {
        requestAnimationFrame(() => {
            if (renaming.value) {
                element.focus();
            }
        });
        return;
    }
    commitRename();
}

function cancelRename(): void {
    renaming.value = false;
}

// A row created from a sibling's context menu asks to be renamed as soon as it is mounted.
watch(
    renameRequestId,
    (id) => {
        if (id === props.container.id) {
            clearRenameRequest(id);
            void startRename();
        }
    },
    { immediate: true }
);

// --- context menu -----------------------------------------------------------------------------

/** What may be created in here — a property of this container's *type*, not of this container. */
const types = computed<ContainerTypeDescriptor[]>(() => creatableTypes(props.container.type));

/**
 * Closing the menu normally returns focus to the row that opened it. When the menu item's job was to
 * put the caret in a rename box — here and in "Rename" — that restore would immediately blur the box
 * and commit an empty edit, so it is suppressed for exactly that one close.
 */
const keepFocusOnClose = ref(false);

function onCloseAutoFocus(event: Event): void {
    if (keepFocusOnClose.value) {
        event.preventDefault();
        keepFocusOnClose.value = false;
    }
}

async function createChild(descriptor: ContainerTypeDescriptor): Promise<void> {
    keepFocusOnClose.value = true;
    if (!(await createInto(props.container.id, descriptor))) {
        keepFocusOnClose.value = false;
    }
}

function renameFromMenu(): void {
    keepFocusOnClose.value = true;
    void startRename();
}

async function deleteSelf(): Promise<void> {
    await removeContainer(props.container.id);
}

// --- drag and drop ----------------------------------------------------------------------------

const dropPosition = ref<DropPosition | undefined>(undefined);

function onDragStart(event: DragEvent): void {
    if (renaming.value) {
        event.preventDefault();
        return;
    }
    // Deliberately *not* gated on `canEdit`. Dragging a row is not by itself a move: the same gesture
    // opens the container in a pane and embeds it in a document, and both of those need only the right
    // to read it. The one destination that mutates the tree is another row, and `isValidDrop` refuses
    // a source the dragger may not edit — so the permission is checked where it actually applies.
    draggingId.value = props.container.id;
    event.dataTransfer?.setData(containerDragType, props.container.id);
    event.dataTransfer?.setData("text/plain", props.container.title);
    if (event.dataTransfer) {
        // `copyMove`, not `move`: dropping a row into the tree moves it, but dropping it into a
        // document makes an embed and copies nothing. A drop target whose `dropEffect` is not in
        // `effectAllowed` is silently refused by the browser, so this has to name both.
        event.dataTransfer.effectAllowed = "copyMove";
    }
}

function onDragEnd(): void {
    draggingId.value = undefined;
    dropPosition.value = undefined;
}

/**
 * A drop is only offered where it could actually succeed: the top and bottom quarters of a row
 * reorder within its parent, the middle moves into it, and anything that would make a container its
 * own descendant is not a target at all.
 */
function isValidDrop(position: DropPosition, dragged: string): boolean {
    if (dragged === props.container.id) {
        return false;
    }
    const parentId = position === "inside" ? props.container.id : props.container.parentId;
    if (!parentId) {
        // A shared root: there is no parent to reorder within, and its place among the other roots is
        // somebody else's business. Dropping *into* it is still offered, which is the branch above.
        return false;
    }
    const source = containersById.get(dragged);
    if (source && !permissionAtLeast(source.permission, "edit")) {
        return false;
    }
    const parent = containersById.get(parentId);
    if (parent && !permissionAtLeast(parent.permission, "edit")) {
        return false;
    }
    return !wouldCreateCycle(dragged, parentId, containersById);
}

function positionFor(event: DragEvent): DropPosition | undefined {
    const dragged = draggingId.value;
    if (!dragged) {
        return undefined;
    }
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5;
    const candidate: DropPosition = ratio < 0.25 ? "before" : ratio > 0.75 ? "after" : "inside";
    if (isValidDrop(candidate, dragged)) {
        return candidate;
    }
    return isValidDrop("inside", dragged) ? "inside" : undefined;
}

/**
 * A drag from outside the browser — files from the desktop (§6.2). It is recognised by the `Files`
 * flavour rather than by the absence of {@link draggingId}, because a drag that started in another tab
 * of the same app looks like an external drag from here too, and only one of the two carries bytes.
 *
 * Files always go *into* the row, never between two rows: "before" and "after" are about sort order
 * among siblings, and a file that has not been created yet has no place in that order to argue about.
 */
const droppingFiles = ref(false);

function onDragOver(event: DragEvent): void {
    if (carriesExternalFiles(event.dataTransfer)) {
        droppingFiles.value = canEdit.value;
        if (!canEdit.value) {
            return;
        }
        event.preventDefault();
        if (event.dataTransfer) {
            // `copy`, not `move`: the file stays on the desktop. A file drag arrives with
            // `effectAllowed: "all"`, so `copy` is in it — but a drop target whose `dropEffect` is
            // outside `effectAllowed` is refused silently, with no event and no error, so this pair
            // is worth reading twice before changing either half.
            event.dataTransfer.dropEffect = "copy";
        }
        return;
    }

    const position = positionFor(event);
    dropPosition.value = position;
    if (!position) {
        return;
    }
    // Without preventDefault the browser treats the row as a non-target and never fires `drop`.
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
    }
}

function onDragLeave(): void {
    dropPosition.value = undefined;
    droppingFiles.value = false;
}

async function onDrop(event: DragEvent): Promise<void> {
    event.preventDefault();

    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length > 0) {
        droppingFiles.value = false;
        dropPosition.value = undefined;
        if (canEdit.value) {
            await uploadFilesInto(props.container.id, files);
        }
        return;
    }

    const dragged = draggingId.value ?? event.dataTransfer?.getData(containerDragType);
    const position = dropPosition.value;
    dropPosition.value = undefined;
    draggingId.value = undefined;
    if (!dragged || !position) {
        return;
    }

    if (position === "inside") {
        await moveContainer(dragged, props.container.id);
        return;
    }

    const parentId = props.container.parentId;
    if (!parentId) {
        return;
    }
    // The server computes the sort key against the siblings *without* the moved container, so the
    // index has to be counted the same way.
    const siblings = childrenOf(parentId).filter((sibling) => sibling.id !== dragged);
    const targetIndex = siblings.findIndex((sibling) => sibling.id === props.container.id);
    if (targetIndex < 0) {
        await moveContainer(dragged, parentId);
        return;
    }
    await moveContainer(dragged, parentId, position === "before" ? targetIndex : targetIndex + 1);
}
</script>

<template>
    <!--
        The accessible name is set explicitly: a treeitem element contains its own subtree, so without
        a label its computed name would be every descendant's title concatenated.
    -->
    <div
        role="treeitem"
        :aria-label="container.title || 'Untitled'"
        :aria-expanded="expandable ? isOpen : undefined"
        :aria-level="depth + 1"
    >
        <ContextMenu>
            <ContextMenuTrigger as-child>
                <div
                    v-tooltip="container.title"
                    data-slot="container-row"
                    class="group relative flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-sm select-none hover:bg-accent/75"
                    :class="[
                        isSelected && 'bg-accent text-accent-foreground',
                        isDragging && 'opacity-50',
                        (dropPosition === 'inside' || droppingFiles) && 'ring-1 ring-brand ring-inset',
                        dropPosition === 'before' && 'shadow-[inset_0_2px_0_0_var(--brand)]',
                        dropPosition === 'after' && 'shadow-[inset_0_-2px_0_0_var(--brand)]'
                    ]"
                    :data-container-id="container.id"
                    :data-dropping-files="droppingFiles || undefined"
                    draggable="true"
                    @click="open"
                    @dblclick="openPermanently"
                    @dragstart="onDragStart"
                    @dragend="onDragEnd"
                    @dragover="onDragOver"
                    @dragleave="onDragLeave"
                    @drop="onDrop"
                >
                    <button
                        v-if="expandable"
                        type="button"
                        class="-mx-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
                        :aria-label="isOpen ? `Collapse ${container.title}` : `Expand ${container.title}`"
                        @click.stop="toggle"
                        @dblclick.stop
                    >
                        <ChevronRight class="size-4 transition-transform" :class="isOpen && 'rotate-90'" />
                    </button>
                    <span v-else class="-mx-0.5 size-4 shrink-0" />

                    <component :is="icon" class="size-4 shrink-0 text-muted-foreground" />

                    <Input
                        v-if="renaming"
                        ref="inputRef"
                        v-model="draft"
                        class="h-6 px-1 py-0 text-sm"
                        aria-label="Container name"
                        @click.stop
                        @dblclick.stop
                        @keydown.enter.prevent="commitRename"
                        @keydown.esc.prevent="cancelRename"
                        @blur="onBlur"
                    />
                    <span v-else class="truncate">{{ container.title || "Untitled" }}</span>

                    <Loader2
                        v-if="childrenPending"
                        class="ml-auto size-3.5 shrink-0 animate-spin text-muted-foreground"
                    />
                </div>
            </ContextMenuTrigger>

            <ContextMenuContent class="w-56" @close-auto-focus="onCloseAutoFocus">
                <ContextMenuSub>
                    <!-- `gap-2` because the sub-trigger, unlike the item, does not space its icon itself. -->
                    <ContextMenuSubTrigger class="gap-2" :disabled="!canEdit">
                        <Plus class="size-4 text-muted-foreground" />
                        New…
                    </ContextMenuSubTrigger>
                    <ContextMenuSubContent class="w-52">
                        <!--
                            `text-muted-foreground` spelled out, on every one of these. The menu item
                            mutes its icons with `[&_svg:not([class*='text-'])]`, and lucide puts the
                            icon's own name in its class list — so `lucide-file-text` matched the
                            escape hatch, and "Document" was the one entry in the list drawn in full
                            black. The same trap waits for any icon with "text" in its name.
                        -->
                        <ContextMenuItem
                            v-for="descriptor in types"
                            :key="descriptor.type"
                            :disabled="descriptor.requiresConfiguration"
                            @select="createChild(descriptor)"
                        >
                            <component :is="resolveIcon(descriptor.icon)" class="size-4 text-muted-foreground" />
                            {{ descriptor.label }}
                        </ContextMenuItem>
                        <div v-if="types.length === 0" class="px-2 py-1.5 text-sm text-muted-foreground">
                            Nothing can be added here
                        </div>
                    </ContextMenuSubContent>
                </ContextMenuSub>
                <ContextMenuSeparator />
                <ContextMenuItem :disabled="!canEdit" @select="renameFromMenu">
                    <Pencil class="size-4 text-muted-foreground" />
                    Rename
                </ContextMenuItem>
                <ContextMenuItem variant="destructive" :disabled="!canEdit" @select="deleteSelf">
                    <Trash2 class="size-4" />
                    Delete
                </ContextMenuItem>
            </ContextMenuContent>
        </ContextMenu>

        <!--
            Indentation is a nested box with a rule down its left edge, not a growing left padding.
            Both line the rows up; only this one draws the branch, and a tree six levels deep is much
            easier to read back out when each level says where it came from. It also means a row never
            has to know how deep it is to look right — `depth` survives only for `aria-level`.
        -->
        <div v-if="isOpen" class="mt-0.5 ml-4 flex flex-col gap-0.5 border-l pl-2" role="group">
            <template v-if="childrenPending && children.length === 0">
                <div v-for="placeholder in 2" :key="placeholder" class="flex h-8 items-center px-2">
                    <Skeleton class="h-3 w-24" />
                </div>
            </template>
            <ContainerRow v-for="child in children" :key="child.id" :container="child" :depth="depth + 1" />
            <p v-if="!childrenPending && children.length === 0" class="px-2 py-1 text-xs text-muted-foreground">
                Empty
            </p>
        </div>
    </div>
</template>
