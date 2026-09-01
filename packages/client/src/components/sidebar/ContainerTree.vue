<script setup lang="ts">
import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuSub,
    ContextMenuSubContent,
    ContextMenuSubTrigger,
    ContextMenuTrigger
} from "@note/ui/context-menu";
import { ScrollArea } from "@note/ui/scroll-area";
import { Skeleton } from "@note/ui/skeleton";
import type { ContainerTypeDescriptor } from "@/lib/api";
import { canContain, ensureContainerTypesLoaded, isReferencable } from "@/state/container-types";
import { canPaste, canPasteLink, clipboardTitle, paste, pasteLink } from "@/state/clipboard";
import {
    containersById,
    homeContainer,
    link as linkContainer,
    loadMoreChildren,
    loadRoots,
    move as moveContainer,
    sharedRoots,
    topLevel,
    topLevelPending
} from "@/state/containers";
import { ClipboardPaste, Link2, Plus } from "@lucide/vue";
import { permissionAtLeast } from "@note/protocol";
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from "vue";
import ContainerRow from "./ContainerRow.vue";
import { ROW_HEIGHT, flattenTree, type FlatRow } from "./flatten";
import FavouriteRows from "./FavouriteRows.vue";
import { useAutoReveal } from "./auto-reveal";
import { creatableTypes, createInto } from "./create";
import { ensureIcons, typeIcon } from "./icons";
import { activeDrag, dragPayload, endDrag, isContainerDrag } from "@/state/drag";
import { carriesExternalFiles, uploadFilesInto } from "./uploads";

/**
 * The hierarchical sidebar (Note.md §6.2).
 *
 * What it shows is the *inside* of the user's private root, not the root itself: §3.2 makes the top
 * level a directory container, and this component is that container's view. So the empty space below
 * the rows is not empty — it is the rest of that directory, and it takes a drop and a right-click the
 * same way a row does. Shared roots are listed after it, as rows, because those are somebody else's
 * tree and clicking into them means something.
 *
 * There is no chrome above the rows at all. The one button that used to live there — a `+` for "new
 * at the top level" — said nothing a right-click on the level itself does not, and it was the only
 * thing keeping a header row alive. Creating in *this* directory is now the same gesture as creating
 * in any other one, which is the point: the top level is a directory like the rest.
 *
 * Every level below the top is fetched on demand by {@link ContainerRow} — a chat with ten thousand
 * messages must cost nothing until someone opens it.
 */
onMounted(() => {
    ensureIcons();
    // Which types exist and which are structural: the tree's rows read the answer synchronously.
    void ensureContainerTypesLoaded();
    void loadRoots();
});

// The tree follows the panes: switching tabs selects what that tab shows and scrolls to it. The
// element is passed as a getter rather than as a ref because all `auto-reveal` wants is somewhere to
// look a row up, and this way it never has to care that the sidebar is a component at all.
const treeElement = useTemplateRef<HTMLElement>("tree");
/**
 * The rows' own container. Separate from {@link treeElement}, which is the whole sidebar body and sits
 * *outside* the scroll box — asking it for the viewport with `closest` answers null, which is a
 * virtual list that never learns it has been scrolled.
 */
const rowsElement = useTemplateRef<HTMLElement>("rowsElement");

// --- the visible window -------------------------------------------------------------------------

/**
 * Every line the tree would draw, and the handful of them that are actually rendered.
 *
 * The rows used to nest: each one rendered its own children, so opening a directory with eight
 * thousand things in it mounted eight thousand components before the first could be painted — 6.3
 * seconds to the first row and 8.6 to settle, measured on 2026-09-01. They are one flat list now
 * ({@link flattenTree}), positioned by index at a fixed stride, and only what fits on screen exists.
 *
 * The stride being a constant is what makes this cheap: no measuring, no observers per row, and a
 * scroll position converts to an index with a division. It is also the constraint — every line must
 * be {@link ROW_HEIGHT} tall, placeholders included, or the rows after it are drawn in the wrong place.
 */
const rows = computed<FlatRow[]>(() => flattenTree([...topLevel.value, ...sharedRoots.value]));

/** The scroll box the rows live in. Owned by `ScrollArea`, so it is found rather than declared. */
const viewport = ref<HTMLElement | undefined>(undefined);
const scrollTop = ref(0);
const viewportHeight = ref(0);

/**
 * How many rows above and below the visible run are kept mounted.
 *
 * Not a smoothness tweak: a row that does not exist cannot be focused, and the keyboard moves the
 * selection one row past the edge routinely. Six is enough that the next row is already there when
 * the focus arrives, and small enough that it costs nothing.
 */
const OVERSCAN = 6;

const range = computed(() => {
    const first = Math.max(0, Math.floor(scrollTop.value / ROW_HEIGHT) - OVERSCAN);
    const visible = Math.ceil((viewportHeight.value || 800) / ROW_HEIGHT) + OVERSCAN * 2;
    return { first, last: Math.min(rows.value.length, first + visible) };
});

const windowed = computed(() =>
    rows.value.slice(range.value.first, range.value.last).map((row, offset) => ({
        row,
        top: (range.value.first + offset) * ROW_HEIGHT
    }))
);

// Set up here rather than beside the template ref above: the watcher inside runs immediately, and
// what it reads is `rows`. Declared after it, that is a temporal dead zone away from a crash.
useAutoReveal(
    () => treeElement.value,
    () => rows.value
);

/**
 * Fetches the next page of a level whose end is in sight.
 *
 * The trigger is the line {@link flattenTree} puts at the end of a partly-loaded level, and the margin
 * is generous on purpose: arriving at the end and *then* asking is a stall the reader sees, where
 * asking twenty rows early is a request that has usually landed by the time they get there.
 */
const REACH_AHEAD = 20;
watch(
    () => [range.value.first, range.value.last, rows.value.length] as const,
    () => {
        const upto = Math.min(rows.value.length, range.value.last + REACH_AHEAD);
        for (let index = range.value.first; index < upto; index += 1) {
            const row = rows.value[index];
            if (row?.kind === "pending") {
                void loadMoreChildren(row.parentId);
            }
        }
    },
    { immediate: true }
);

/** The full height the rows would occupy, so the scrollbar means what it says. */
const totalHeight = computed(() => rows.value.length * ROW_HEIGHT);

function readViewport(): void {
    const element = viewport.value;
    if (element) {
        scrollTop.value = element.scrollTop;
        viewportHeight.value = element.clientHeight;
    }
}

let observer: ResizeObserver | undefined;

onMounted(() => {
    viewport.value = rowsElement.value?.closest<HTMLElement>("[data-slot=scroll-area-viewport]") ?? undefined;
    const element = viewport.value;
    if (!element) {
        return;
    }
    element.addEventListener("scroll", readViewport, { passive: true });
    observer = new ResizeObserver(readViewport);
    observer.observe(element);
    readViewport();
});

onBeforeUnmount(() => {
    viewport.value?.removeEventListener("scroll", readViewport);
    observer?.disconnect();
});

// Collapsing a level shortens the list, and a scroll position past the new end leaves the window
// looking at nothing. The browser corrects `scrollTop` itself; this is what notices that it did.
watch(totalHeight, () => requestAnimationFrame(readViewport));

// --- creating at the top level ------------------------------------------------------------------

// Always "directory": the private root is one, and what may be created inside a container is a
// property of its type, not of the container.
const types = computed<ContainerTypeDescriptor[]>(() => creatableTypes("directory"));

const canEdit = computed(
    () => homeContainer.value !== undefined && permissionAtLeast(homeContainer.value.permission, "edit")
);

/**
 * Closing a context menu returns focus to whatever opened it — here, the tree's own scroll viewport.
 * The menu item's job was to put the caret in the new row's rename box, so that restore lands a
 * fraction of a second later, blurs the box, and `ContainerRow` reads a blur with a real
 * `relatedTarget` as "the user clicked away" and commits `New directory`.
 *
 * `ContainerRow` has suppressed this on its own menu since the beginning; the tree's empty space is
 * the second door to the same action and never got it. It is only visible when the round trip is slow
 * enough for the box to appear *before* the menu has finished animating away — which is why it read as
 * an occasional flake in the suite rather than as a bug.
 */
const keepFocusOnClose = ref(false);

function onCloseAutoFocus(event: Event): void {
    if (keepFocusOnClose.value) {
        event.preventDefault();
        keepFocusOnClose.value = false;
    }
}

async function createAtTopLevel(descriptor: ContainerTypeDescriptor): Promise<void> {
    const home = homeContainer.value;
    if (!home) {
        return;
    }
    keepFocusOnClose.value = true;
    if (!(await createInto(home.id, descriptor))) {
        keepFocusOnClose.value = false;
    }
}

// --- pasting at the top level ---------------------------------------------------------------------

const pasteAllowed = computed(() => canPaste(homeContainer.value?.id));
const pasteLinkAllowed = computed(() => canPasteLink(homeContainer.value?.id));

async function pasteHere(): Promise<void> {
    if (homeContainer.value) {
        await paste(homeContainer.value.id);
    }
}

async function pasteLinkHere(): Promise<void> {
    if (homeContainer.value) {
        await pasteLink(homeContainer.value.id);
    }
}

// --- dropping on the top level ------------------------------------------------------------------

const droppingHere = ref(false);

/**
 * Whether the pointer is over *this* level rather than over one of its rows or inside one of them.
 *
 * Drag events bubble, so a drop that a row has already dealt with — moved into it, ordered before it
 * — arrives here too, and this is what stops the same gesture from being carried out twice with two
 * different meanings, the second one silently winning.
 *
 * A row's *children* are the other half of that. They are not rows, so the row test alone let a drag
 * over the indented gutter beside a nested child — a strip that is there at every level — read as
 * "the empty space of the tree", and the drop moved the container to the top level from six levels
 * down. `ContainerRow` handles that strip itself, at the level it is drawn; here it is somebody
 * else's business.
 */
function overEmptySpace(event: DragEvent): boolean {
    if (!(event.target instanceof Element)) {
        return true;
    }
    return (
        event.target.closest("[data-slot=container-row]") === null &&
        // The line an open level draws in place of its children belongs to *that* level, not to the
        // top one. It used to be a box (`container-children`) nested inside the row; flattening the
        // tree made it a row of its own, and this guard went on naming the box — so the tree claimed
        // it, and a container dropped on an empty folder was moved to the top level instead. Both
        // handlers ran, which is why it showed up as a flake rather than as a straight failure.
        event.target.closest("[data-slot=container-placeholder]") === null
    );
}

function onDragOver(event: DragEvent): void {
    if (!canEdit.value || !overEmptySpace(event)) {
        droppingHere.value = false;
        return;
    }
    const external = carriesExternalFiles(event.dataTransfer);
    if (!external && !isContainerDrag(event)) {
        return;
    }
    const drag = activeDrag.value;
    // `null` is a tab with no container behind it; nothing here has anything to do with one.
    const dragged = drag?.containerId ?? undefined;
    // Only a *tree* drag moves anything into the top level. Everything else files a link (ADR 0012).
    const linkOnly = drag !== undefined && drag.origin !== "tree";
    // A row already inside the top level would be moved to where it already is. Refusing the drop
    // outright is kinder than accepting one that does nothing. A drag that is only ever going to
    // *link* is exempt: a second name for something at the top level is a real thing to want.
    if (!external && dragged && !linkOnly && topLevel.value.some((item) => item.id === dragged)) {
        return;
    }
    if (!external && dragged && !outcomeFor(dragged, linkOnly)) {
        return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
        const linking = !external && dragged !== undefined && outcomeFor(dragged, linkOnly)?.link;
        event.dataTransfer.dropEffect = external || linking ? "copy" : "move";
    }
    droppingHere.value = true;
}

/**
 * What dropping something on the top level would do — the same two-outcome rule the rows apply
 * (§2.3): a move when this directory will hold it, a link when it will not and the type allows one.
 */
function outcomeFor(dragged: string, linkOnly: boolean): { link: boolean } | undefined {
    const source = containersById.get(dragged);
    if (linkOnly) {
        // A tab or a block filed at the top level leaves a name, never the thing (ADR 0012).
        return canContain(homeContainer.value?.type, "link") ? { link: true } : undefined;
    }
    if (canContain(homeContainer.value?.type, source?.type)) {
        return { link: false };
    }
    const linked = source?.linkTo !== undefined && source.linkTo !== null;
    if (!linked && !isReferencable(source?.type)) {
        return undefined;
    }
    return canContain(homeContainer.value?.type, "link") ? { link: true } : undefined;
}

function onDragLeave(): void {
    droppingHere.value = false;
}

async function onDrop(event: DragEvent): Promise<void> {
    const home = homeContainer.value;
    droppingHere.value = false;
    if (!home || !canEdit.value || !overEmptySpace(event)) {
        return;
    }
    event.preventDefault();

    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length > 0) {
        await uploadFilesInto(home.id, files);
        return;
    }

    const drag = dragPayload(event);
    // `null` is a tab with no container behind it; nothing here has anything to do with one.
    const dragged = drag?.containerId ?? undefined;
    endDrag();
    const outcome = drag && dragged ? outcomeFor(dragged, drag.origin !== "tree") : undefined;
    if (!dragged || !outcome) {
        return;
    }
    if (outcome.link) {
        const source = containersById.get(dragged);
        await linkContainer(source?.linkTo ?? dragged, home.id);
        return;
    }
    await moveContainer(dragged, home.id);
}
</script>

<template>
    <div ref="tree" class="flex min-h-0 flex-1 flex-col">
        <!-- Above the scroller, not inside it: the favourites are a fixed handful and the tree below
             them is what scrolls. Being outside also keeps them clear of the drop and right-click
             semantics of the rows' container, where the empty space *is* the top level. -->
        <FavouriteRows />

        <!--
            `scroll-area-fill` (index.css) is load-bearing here: without it the rows' container ends
            where the rows do, and "the space below them is the rest of the top level" is not true —
            a drop or a right-click a centimetre under the last row hits nothing at all.
        -->
        <ScrollArea class="scroll-area-fill min-h-0 flex-1">
            <ContextMenu>
                <ContextMenuTrigger as-child>
                    <!-- `flex-1` so the run below the last row belongs to the top level: the empty
                         space is the rest of that directory, not padding. It is what takes the drop
                         and what the "New…" menu below creates into. -->
                    <div
                        ref="rowsElement"
                        class="flex flex-1 flex-col gap-0.5 px-1.5 py-1.5"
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

                        <!--
                            The rows are positioned rather than stacked: this box is as tall as the
                            whole tree so the scrollbar is honest, and each rendered row sits at its
                            index. Shared roots are in the same list — somebody else's tree is a row
                            at the top level, because entering it is a decision — and everything
                            below the visible run costs an object in an array rather than a component.
                        -->
                        <div class="relative" :style="{ height: `${totalHeight}px` }">
                            <div
                                v-for="entry in windowed"
                                :key="entry.row.key"
                                class="absolute inset-x-0"
                                :style="{ top: `${entry.top}px` }"
                            >
                                <ContainerRow
                                    v-if="entry.row.kind === 'row'"
                                    :container="entry.row.container"
                                    :depth="entry.row.depth"
                                    :position="entry.row.position"
                                    :siblings="entry.row.siblings"
                                />
                                <ContainerRow
                                    v-else-if="containersById.get(entry.row.parentId)"
                                    :container="containersById.get(entry.row.parentId)!"
                                    :depth="entry.row.depth"
                                    :placeholder="entry.row.kind"
                                />
                            </div>
                        </div>

                        <p
                            v-if="!topLevelPending && topLevel.length === 0 && sharedRoots.length === 0"
                            class="px-2 py-2 text-sm text-muted-foreground"
                        >
                            Nothing here yet. Right-click to add something.
                        </p>
                    </div>
                </ContextMenuTrigger>

                <ContextMenuContent class="w-56" data-testid="tree-menu" @close-auto-focus="onCloseAutoFocus">
                    <ContextMenuSub>
                        <!-- `gap-2` because the sub-trigger, unlike the item, does not space its icon itself. -->
                        <ContextMenuSubTrigger class="gap-2" :disabled="!canEdit">
                            <Plus class="size-4 text-muted-foreground" />
                            New…
                        </ContextMenuSubTrigger>
                        <ContextMenuSubContent class="w-52">
                            <!-- The colour is explicit for the reason `ContainerRow`'s copy of this
                                 menu explains: lucide's class names collide with the item's own
                                 "leave a coloured icon alone" selector. -->
                            <ContextMenuItem
                                v-for="descriptor in types"
                                :key="descriptor.type"
                                @select="createAtTopLevel(descriptor)"
                            >
                                <component :is="typeIcon(descriptor)" class="size-4 text-muted-foreground" />
                                {{ descriptor.label }}
                            </ContextMenuItem>
                            <div v-if="types.length === 0" class="px-2 py-1.5 text-sm text-muted-foreground">
                                Nothing can be added here
                            </div>
                        </ContextMenuSubContent>
                    </ContextMenuSub>
                    <ContextMenuItem :disabled="!pasteAllowed" @select="pasteHere">
                        <ClipboardPaste class="size-4 text-muted-foreground" />
                        {{ clipboardTitle ? `Paste “${clipboardTitle}”` : "Paste" }}
                    </ContextMenuItem>
                    <ContextMenuItem :disabled="!pasteLinkAllowed" @select="pasteLinkHere">
                        <Link2 class="size-4 text-muted-foreground" />
                        Paste reference
                    </ContextMenuItem>
                </ContextMenuContent>
            </ContextMenu>
        </ScrollArea>
    </div>
</template>
