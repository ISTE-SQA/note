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
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import type { ContainerTypeDescriptor } from "@/lib/api";
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import {
    childrenOf,
    containersById,
    create as createContainer,
    expanded,
    isExpandable,
    loadingChildren,
    move as moveContainer,
    remove as removeContainer,
    rename as renameContainer,
    selectedContainerId,
    toggleExpanded
} from "@/state/containers";
import { openContainer } from "@/components/search/navigate";
import { wouldCreateCycle } from "@note/container-model";
import { permissionAtLeast, type Container } from "@note/protocol";
import { ChevronRight, Loader2 } from "@lucide/vue";
import { computed, nextTick, ref, watch, type ComponentPublicInstance } from "vue";
import { toast } from "vue-sonner";
import { resolveIcon } from "./icons";
import {
    clearRenameRequest,
    containerDragType,
    draggingId,
    renameRequestId,
    requestRename,
    type DropPosition
} from "./state";
import { carriesExternalFiles, uploadFilesInto } from "./uploads";

/**
 * One row of the hierarchical sidebar, recursive in its own children (Note.md §6.2).
 *
 * The dual behaviour is the part that is easy to get wrong: **the chevron expands, clicking anywhere
 * else opens the container**. A row is both content and a branch, so the two gestures must never be
 * collapsed into one.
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

// --- opening and expanding --------------------------------------------------------------------

function open(): void {
    if (renaming.value) {
        return;
    }
    // A **preview** tab (§6.3): clicking down the tree is how a person looks for something, and it
    // must not leave twenty tabs behind. The tab becomes permanent when it is edited, double-clicked
    // or dragged — the VS Code rule.
    void openContainer(props.container.id, { preview: true });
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

const types = ref<ContainerTypeDescriptor[]>([]);
const typesPending = ref(false);

/** The creatable types depend on this container's type (`creatableIn`), so they load on open. */
async function onMenuToggle(isMenuOpen: boolean): Promise<void> {
    if (!isMenuOpen || !canEdit.value || typesPending.value || types.value.length > 0) {
        return;
    }
    typesPending.value = true;
    try {
        types.value = await api.listContainerTypes(props.container.type);
    } catch (error) {
        logger.warn("could not list container types", error);
        toast.error("Could not load the list of container types");
    } finally {
        typesPending.value = false;
    }
}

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
    const created = await createContainer(props.container.id, descriptor.type, `New ${descriptor.label}`);
    if (created) {
        // Permanent, not a preview: a container somebody just made is one they meant to work in.
        void openContainer(created.id);
        requestRename(created.id);
    } else {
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
        // Reordering roots would be a move to the top level, which the server refuses by design.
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
        <ContextMenu @update:open="onMenuToggle">
            <ContextMenuTrigger as-child>
                <div
                    data-slot="container-row"
                    class="group relative flex h-7 cursor-pointer items-center gap-1 rounded-md pr-1 text-sm select-none hover:bg-accent hover:text-accent-foreground"
                    :class="[
                        isSelected && 'bg-accent text-accent-foreground',
                        isDragging && 'opacity-50',
                        (dropPosition === 'inside' || droppingFiles) && 'ring-1 ring-primary ring-inset',
                        dropPosition === 'before' && 'shadow-[inset_0_2px_0_0_var(--primary)]',
                        dropPosition === 'after' && 'shadow-[inset_0_-2px_0_0_var(--primary)]'
                    ]"
                    :style="{ paddingLeft: `${depth * 12 + 4}px` }"
                    :data-container-id="container.id"
                    :data-dropping-files="droppingFiles || undefined"
                    :title="container.title"
                    draggable="true"
                    @click="open"
                    @dblclick="startRename"
                    @dragstart="onDragStart"
                    @dragend="onDragEnd"
                    @dragover="onDragOver"
                    @dragleave="onDragLeave"
                    @drop="onDrop"
                >
                    <button
                        v-if="expandable"
                        type="button"
                        class="flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent-foreground/10"
                        :aria-label="isOpen ? `Collapse ${container.title}` : `Expand ${container.title}`"
                        @click.stop="toggle"
                        @dblclick.stop
                    >
                        <ChevronRight class="size-3.5 transition-transform" :class="isOpen && 'rotate-90'" />
                    </button>
                    <span v-else class="size-4 shrink-0" />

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
                        @blur="commitRename"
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
                    <ContextMenuSubTrigger :disabled="!canEdit">New…</ContextMenuSubTrigger>
                    <ContextMenuSubContent class="w-52">
                        <div v-if="typesPending" class="px-2 py-1.5 text-sm text-muted-foreground">Loading…</div>
                        <ContextMenuItem
                            v-for="descriptor in types"
                            :key="descriptor.type"
                            :disabled="descriptor.requiresConfiguration"
                            @select="createChild(descriptor)"
                        >
                            <component :is="resolveIcon(descriptor.icon)" class="size-4" />
                            {{ descriptor.label }}
                        </ContextMenuItem>
                        <div
                            v-if="!typesPending && types.length === 0"
                            class="px-2 py-1.5 text-sm text-muted-foreground"
                        >
                            Nothing can be added here
                        </div>
                    </ContextMenuSubContent>
                </ContextMenuSub>
                <ContextMenuSeparator />
                <ContextMenuItem :disabled="!canEdit" @select="renameFromMenu">Rename</ContextMenuItem>
                <ContextMenuItem variant="destructive" :disabled="!canEdit" @select="deleteSelf">
                    Delete
                </ContextMenuItem>
            </ContextMenuContent>
        </ContextMenu>

        <div v-if="isOpen" role="group">
            <template v-if="childrenPending && children.length === 0">
                <div
                    v-for="placeholder in 2"
                    :key="placeholder"
                    class="flex h-7 items-center"
                    :style="{ paddingLeft: `${(depth + 1) * 12 + 24}px` }"
                >
                    <Skeleton class="h-3 w-24" />
                </div>
            </template>
            <ContainerRow v-for="child in children" :key="child.id" :container="child" :depth="depth + 1" />
            <p
                v-if="!childrenPending && children.length === 0"
                class="py-1 text-xs text-muted-foreground"
                :style="{ paddingLeft: `${(depth + 1) * 12 + 24}px` }"
            >
                Empty
            </p>
        </div>
    </div>
</template>
