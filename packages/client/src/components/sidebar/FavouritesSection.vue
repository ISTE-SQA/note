<script setup lang="ts">
import { ScrollArea } from "@note/ui/scroll-area";
import { addFavouriteAt, ensureFavouritesLoaded, favourites } from "@/state/favourites";
import { activeDrag, dragPayload, dropIndicator, endDrag, isContainerDrag, leftElement } from "@/state/drag";
import { containersById } from "@/state/containers";
import { computed, onMounted } from "vue";
import { flattenTree, type FlatRow } from "./flatten";
import SidebarRows from "./SidebarRows.vue";

/**
 * The favourites, as a tree of their own (§6.4).
 *
 * They used to be flat rows, on the argument that "a favourite is a shortcut to a container, not a
 * second place where it lives" — and a row with a chevron would be claiming otherwise. That argument
 * was wrong in the way that is easy to be wrong: it is about what a favourite *is*, and the chevron is
 * about what somebody wants to *do*. Pinning a project folder and then having to find it again in the
 * tree below to see what is in it is the whole gesture undone. The expansion state is the row's own
 * (`rowKey`, scope `favourites`), so opening a folder here leaves the same folder in the tree exactly
 * as it was — which is the thing the old argument was actually protecting.
 *
 * What is still true: a favourite belongs to a person and to no place, so this section is a **list**
 * and its order is a setting. Dropping between two rows pins or reorders; dropping *into* one is an
 * ordinary move into that container, because that row names a real thing (`ContainerRow`).
 */
onMounted(ensureFavouritesLoaded);

const rows = computed<FlatRow[]>(() => flattenTree(favourites.value, "favourites"));

/* --- dropping into the section itself ------------------------------------------------------------ */

/**
 * The space below the last favourite, and the whole section while it is empty.
 *
 * It is what makes "drag something here to pin it" a true sentence: a section with three favourites is
 * mostly empty space, and a drop there has one obvious meaning — put it at the end. Without it the
 * only target would be the 34px strip between two existing rows, which is a gesture people give up on.
 */
const droppingHere = dropIndicator(false);

/** Whether the pointer is over the section's own space rather than over one of its rows. */
function overEmptySpace(event: DragEvent): boolean {
    if (!(event.target instanceof Element)) {
        return true;
    }
    return (
        event.target.closest("[data-slot=container-row]") === null &&
        event.target.closest("[data-slot=container-placeholder]") === null &&
        // The strip above the pinned rows (`sticky.ts`) covers rows, not the end of the list.
        event.target.closest("[data-slot=sidebar-pinned]") === null
    );
}

function onDragOver(event: DragEvent): void {
    if (!overEmptySpace(event) || !isContainerDrag(event)) {
        droppingHere.value = false;
        return;
    }
    // `null` is a tab with nothing behind it (ADR 0012); there is no container to pin.
    if (!activeDrag.value?.containerId) {
        return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
        // Never `move`: pinning changes nothing about where the container lives.
        event.dataTransfer.dropEffect = "copy";
    }
    droppingHere.value = true;
}

function onDragLeave(event: DragEvent): void {
    if (leftElement(event)) {
        droppingHere.value = false;
    }
}

async function onDrop(event: DragEvent): Promise<void> {
    droppingHere.value = false;
    if (!overEmptySpace(event)) {
        return;
    }
    event.preventDefault();
    const drag = dragPayload(event);
    const dragged = drag?.containerId ?? undefined;
    endDrag();
    if (!dragged) {
        return;
    }
    // A link's target, never the link: a favourite of a second name for something breaks the first
    // time somebody tidies the tree, and what was meant was the thing.
    await addFavouriteAt(containersById.get(dragged)?.linkTo ?? dragged);
}
</script>

<template>
    <ScrollArea class="scroll-area-fill min-h-0 flex-1">
        <div
            class="flex min-h-full flex-col px-1.5 pt-1 pb-1.5"
            :class="droppingHere && 'rounded-md ring-1 ring-brand ring-inset'"
            role="tree"
            aria-label="Favourites"
            data-testid="favourites"
            :data-dropping="droppingHere || undefined"
            @dragover="onDragOver"
            @dragleave="onDragLeave"
            @drop="onDrop"
        >
            <SidebarRows :rows="rows" scope="favourites" />

            <!--
                Only ever seen in the gap between the setting arriving and the containers it names
                being fetched: the section is not drawn at all when nothing is pinned
                (`ContainerTree`), so "no favourites" is not a state this has to describe. It is here
                so that the gap is a line of text rather than a section that flickers.
            -->
            <p v-if="favourites.length === 0" class="select-none px-2 py-1.5 text-xs text-muted-foreground">Loading…</p>
        </div>
    </ScrollArea>
</template>
