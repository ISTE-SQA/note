<script setup lang="ts">
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import type { ContainerTypeDescriptor } from "@/lib/api";
import {
    homeContainer,
    loadRoots,
    move as moveContainer,
    sharedRoots,
    topLevel,
    topLevelPending
} from "@/state/containers";
import { permissionAtLeast } from "@note/protocol";
import { Plus } from "@lucide/vue";
import { onMounted, ref } from "vue";
import ContainerRow from "./ContainerRow.vue";
import { creatableTypes, createInto } from "./create";
import { ensureIcons, resolveIcon } from "./icons";
import { containerDragType, draggingId } from "./state";
import { carriesExternalFiles, uploadFilesInto } from "./uploads";

/**
 * The hierarchical sidebar (Note.md §6.2).
 *
 * What it shows is the *inside* of the user's private root, not the root itself: §3.2 makes the top
 * level a directory container, and this component is that container's view. So the empty space below
 * the rows is not empty — it is the rest of that directory, and it accepts a drop and a "New…" the
 * same way a row does. Shared roots are listed after it, as rows, because those are somebody else's
 * tree and clicking into them means something.
 *
 * Every level below the top is fetched on demand by {@link ContainerRow} — a chat with ten thousand
 * messages must cost nothing until someone opens it.
 */
onMounted(() => {
    ensureIcons();
    void loadRoots();
});

// --- creating at the top level ------------------------------------------------------------------

const types = ref<ContainerTypeDescriptor[]>([]);
const typesPending = ref(false);

async function onMenuToggle(open: boolean): Promise<void> {
    if (!open || typesPending.value || types.value.length > 0) {
        return;
    }
    typesPending.value = true;
    // Always "directory": the private root is one, and what may be created in it is a property of the
    // type, not of the container.
    types.value = await creatableTypes("directory");
    typesPending.value = false;
}

async function createAtTopLevel(descriptor: ContainerTypeDescriptor): Promise<void> {
    const home = homeContainer.value;
    if (home) {
        await createInto(home.id, descriptor);
    }
}

// --- dropping on the top level ------------------------------------------------------------------

const droppingHere = ref(false);

function canDrop(): boolean {
    const home = homeContainer.value;
    return home !== undefined && permissionAtLeast(home.permission, "edit");
}

function onDragOver(event: DragEvent): void {
    if (!canDrop()) {
        return;
    }
    const external = carriesExternalFiles(event.dataTransfer);
    const container =
        draggingId.value !== undefined || (event.dataTransfer?.types.includes(containerDragType) ?? false);
    if (!external && !container) {
        return;
    }
    // A row already inside the top level would be moved to where it already is. Refusing the drop
    // outright is kinder than accepting one that does nothing.
    if (container && draggingId.value && topLevel.value.some((item) => item.id === draggingId.value)) {
        return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = external ? "copy" : "move";
    }
    droppingHere.value = true;
}

function onDragLeave(): void {
    droppingHere.value = false;
}

async function onDrop(event: DragEvent): Promise<void> {
    const home = homeContainer.value;
    droppingHere.value = false;
    if (!home || !canDrop()) {
        return;
    }
    event.preventDefault();

    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length > 0) {
        await uploadFilesInto(home.id, files);
        return;
    }

    const dragged = draggingId.value ?? event.dataTransfer?.getData(containerDragType);
    draggingId.value = undefined;
    if (dragged) {
        await moveContainer(dragged, home.id);
    }
}
</script>

<template>
    <div class="flex min-h-0 flex-1 flex-col">
        <!--
            No label. The sidebar is the only tree in the window and the rail's mark is what opens it;
            a row of chrome reading "Containers" told nobody anything they could not see. What is left
            is the one thing a header is for — the action that belongs to the level being shown.
        -->
        <div class="flex h-9 shrink-0 items-center justify-end px-1.5">
            <DropdownMenu @update:open="onMenuToggle">
                <!-- No tooltip wrapper. A `DropdownMenuTrigger as-child` around a `TooltipTrigger
                     as-child` leaves the menu without a usable anchor, and it opens off-screen. The
                     title attribute says the same thing at no risk. -->
                <DropdownMenuTrigger as-child>
                    <button
                        type="button"
                        class="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        aria-label="New container"
                        title="New at the top level"
                        data-testid="tree-new"
                    >
                        <Plus class="size-4" />
                    </button>
                </DropdownMenuTrigger>

                <DropdownMenuContent align="end" class="w-52">
                    <div v-if="typesPending" class="px-2 py-1.5 text-sm text-muted-foreground">Loading…</div>
                    <DropdownMenuItem
                        v-for="descriptor in types"
                        :key="descriptor.type"
                        :disabled="descriptor.requiresConfiguration"
                        @select="createAtTopLevel(descriptor)"
                    >
                        <component :is="resolveIcon(descriptor.icon)" class="size-4" />
                        {{ descriptor.label }}
                    </DropdownMenuItem>
                    <div v-if="!typesPending && types.length === 0" class="px-2 py-1.5 text-sm text-muted-foreground">
                        Nothing can be added here
                    </div>
                </DropdownMenuContent>
            </DropdownMenu>
        </div>

        <ScrollArea class="min-h-0 flex-1">
            <!-- `min-h-full` so the run below the last row is part of the drop target: the empty space
                 is the rest of the top-level directory, not padding. -->
            <div
                class="flex min-h-full flex-col gap-0.5 px-1.5 pb-6"
                :class="droppingHere && 'rounded-md ring-1 ring-brand ring-inset'"
                role="tree"
                aria-label="Containers"
                data-testid="container-tree"
                :data-dropping="droppingHere || undefined"
                @dragover="onDragOver"
                @dragleave="onDragLeave"
                @drop="onDrop"
            >
                <template v-if="topLevelPending">
                    <div v-for="placeholder in 3" :key="placeholder" class="flex h-8 items-center px-2">
                        <Skeleton class="h-3 w-28" />
                    </div>
                </template>

                <ContainerRow v-for="container in topLevel" :key="container.id" :container="container" :depth="0" />

                <!-- Somebody else's tree. Rendered as a row, because entering it is a decision. -->
                <ContainerRow v-for="root in sharedRoots" :key="root.id" :container="root" :depth="0" />

                <p
                    v-if="!topLevelPending && topLevel.length === 0 && sharedRoots.length === 0"
                    class="px-2 py-2 text-sm text-muted-foreground"
                >
                    Nothing here yet.
                </p>
            </div>
        </ScrollArea>
    </div>
</template>
