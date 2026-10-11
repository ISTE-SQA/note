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
} from "@note/ui/context-menu";
import { noClickThrough } from "@note/ui/lib/click-through";
import { ScrollArea } from "@note/ui/scroll-area";
import { Skeleton } from "@note/ui/skeleton";
import PanelResizer from "@/components/layout/PanelResizer.vue";
import type { ContainerTypeDescriptor } from "@/lib/api";
import { canContain, ensureContainerTypesLoaded, isReferencable } from "@/state/container-types";
import { canPaste, canPasteLink, clipboardTitle, paste, pasteLink } from "@/state/clipboard";
import { asOneGesture } from "@/state/undo";
import {
    containersById,
    homeContainer,
    link as linkContainer,
    loadRoots,
    move as moveContainer,
    topLevel,
    topLevelPending
} from "@/state/containers";
import { ClipboardPaste, Link2, Plus, Upload } from "@lucide/vue";
import { permissionAtLeast } from "@note/protocol";
import { computed, onMounted, ref, useTemplateRef } from "vue";
import { flattenTree, rowBody, type FlatRow } from "./flatten";
import FavouritesSection from "./FavouritesSection.vue";
import SharedSection from "./SharedSection.vue";
import SidebarRows from "./SidebarRows.vue";
import SidebarSection from "./SidebarSection.vue";
import {
    clampSectionHeight,
    favouritesCollapsed,
    favouritesHeight,
    filesCollapsed,
    sectionMinHeight,
    sharedCollapsed,
    sharedHeight
} from "@/state/shell";
import { favouriteIds, favourites } from "@/state/favourites";
import { ensureSharesLoaded, sharedWithMe } from "@/state/sharing";
import { useAutoReveal } from "./auto-reveal";
import { creatableTypes, createInto } from "./create";
import { ensureIcons, typeIcon } from "./icons";
import { activeDrag, dragPayload, dropIndicator, endDrag, isContainerDrag } from "@/state/drag";
import { addDropped, carriesExternalFiles, chooseFilesInto, fileDropTarget, readDrop } from "./uploads";
import { clearMarks, markedCount } from "./selection";

/**
 * The hierarchical sidebar (Note.md §6.2).
 *
 * What it shows is the *inside* of the user's private root, not the root itself: §3.2 makes the top
 * level a directory container, and this component is that container's view. So the empty space below
 * the rows is not empty — it is the rest of that directory, and it takes a drop and a right-click the
 * same way a row does.
 *
 * **Only this account's own things.** Shared roots used to be rows at the bottom of this list, on the
 * argument that somebody else's tree is a place you enter — which was true and is now the Shared
 * section's job (ADR 0112). Leaving them here as well would list the same container twice in one
 * sidebar, once under a heading saying whose it is and once under nothing at all.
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
    // What other people have shared. Asked here as well as by the section itself, so that the marks
    // on the rows of *this* tree are right even while the Shared section is collapsed.
    ensureSharesLoaded();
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
 * be {@link rowHeight} tall, placeholders included, or the rows after it are drawn in the wrong place.
 */
const rows = computed<FlatRow[]>(() => flattenTree(topLevel.value));

/**
 * **Clicking the empty space below the rows drops the selection.**
 *
 * That space is the rest of the top-level directory (see the note on the template), so a click in it
 * is a click on no row — which everywhere else in the product means "never mind". Escape means the
 * same thing and is bound beside it; the rows are focusable, so a keystroke on one reaches this.
 *
 * The guard is what keeps it from firing on every click in the tree: this is on the rows' container
 * and the rows are inside it, so a click on a row bubbles here a moment after that row has decided
 * what the click meant. `currentTarget` is the only thing that tells the two apart — a row's click
 * lands on the row and reaches here on the way up, and a click in the empty space *starts* here.
 */
function clearMarksOnEmptySpace(event: MouseEvent): void {
    if (event.target === event.currentTarget && markedCount.value > 0) {
        clearMarks();
    }
}

// Set up here rather than beside the template ref above: the watcher inside runs immediately, and
// what it reads is `rows`. Declared after it, that is a temporal dead zone away from a crash.
useAutoReveal(
    () => treeElement.value,
    () => rows.value
);

/* --- how the three sections share the column ----------------------------------------------------- */

/**
 * **A section that has nothing in it is not drawn at all** — not as a header, not as an empty state.
 *
 * An empty section with a heading is a permanent instruction to use a feature, at the top and bottom
 * of the one panel a person looks at all day; and the alternatives are worse in both directions,
 * which is how this arrived here by elimination. Giving an empty section its full height wastes it;
 * shrinking it to a header takes its divider away, because there is then no size to drag. Not drawing
 * it takes the question away.
 *
 * The favourites are keyed off the **setting** rather than off the resolved containers, so the
 * section does not appear and vanish again while the ids it holds are being fetched.
 *
 * The first favourite is therefore made from a row's context menu rather than by dragging. That is
 * the trade: the drop target for pinning only exists once there is one pinned thing, which is the
 * same bargain the section made before it was a tree.
 */
const showFavourites = computed(() => favouriteIds.value.length > 0);
const showShared = computed(() => sharedWithMe.value.length > 0);

/**
 * Which section takes the space nobody claimed.
 *
 * Normally the files tree, which is why it is the one with no stored height. But a collapsed section
 * cannot fill anything, and a sidebar whose sections all have a fixed height leaves a band of empty
 * grey at the bottom that nothing owns and nothing explains. So the job passes down the stack: files,
 * then what is shared, then the favourites — and whichever section holds it loses its divider,
 * because there is no longer a size to drag.
 */
const fillingSection = computed<"files" | "shared" | "favourites">(() => {
    if (!filesCollapsed.value) {
        return "files";
    }
    if (showShared.value && !sharedCollapsed.value) {
        return "shared";
    }
    return "favourites";
});

/**
 * How tall each end section is, or `undefined` for the one holding the leftover space.
 *
 * **An open section always has its height, empty or not, and therefore always has its divider.** That
 * was not the first answer: a section with nothing in it used to shrink to its header, so an empty
 * Favourites cost the files tree nothing — and the divider went with it, because there was no size
 * left to drag. It reads as a control that is missing, which is worse than the space it saved. A
 * section that is in the way is what the header's chevron is for, and that one is always there.
 *
 * The defaults are small for the same reason the shrinking was tried: neither of these is the section
 * somebody spends the day in.
 */
const favouritesSize = computed(() => (fillingSection.value === "favourites" ? undefined : favouritesHeight.value));

const sharedSize = computed(() => (fillingSection.value === "shared" ? undefined : sharedHeight.value));

/** And which of the three is holding the leftover space, which is a different question (`fill`). */
const favouritesFills = computed(() => fillingSection.value === "favourites");
const sharedFills = computed(() => fillingSection.value === "shared");
const filesFill = computed(() => fillingSection.value === "files");

/**
 * Dragging a divider sets the **ceiling** of the section above or below it, and the files tree takes
 * whatever is left. Which is why only two numbers are stored: a third would have to agree with the
 * window, and the window is the one thing none of them knows about.
 */
function resizeFavourites(height: number): void {
    favouritesHeight.value = clampSectionHeight(height);
}

function resizeShared(height: number): void {
    sharedHeight.value = clampSectionHeight(height);
}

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

const droppingHere = dropIndicator(false);

/**
 * Files dropped on a row that holds none land in the level it is in (`fileTargetFor`), and for a row
 * at the top that level is this one — so the ring goes round the tree, not round the row.
 */
const droppingFilesHere = computed(
    () => fileDropTarget.value !== undefined && fileDropTarget.value === homeContainer.value?.id
);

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
        event.target.closest("[data-slot=container-placeholder]") === null &&
        // The strip above the rows pinned at the top (`sticky.ts`) covers rows scrolling beneath it:
        // a drop there is on nothing anybody can see, so it is not the top level's either.
        event.target.closest("[data-slot=sidebar-pinned]") === null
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
    if (external) {
        fileDropTarget.value = homeContainer.value?.id;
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
    // Somebody else's container is a link here too, for the reason `ContainerRow.dropInto` gives at
    // length: ownership follows the tree and never moves (ADR 0112). This is the gesture the Shared
    // section exists to make — drag what somebody shared into your own sidebar and keep a name for it.
    const foreign = source !== undefined && source.ownerId !== homeContainer.value?.ownerId;
    if (!foreign && canContain(homeContainer.value?.type, source?.type)) {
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
    fileDropTarget.value = undefined;
}

async function onDrop(event: DragEvent): Promise<void> {
    const home = homeContainer.value;
    droppingHere.value = false;
    if (!home || !canEdit.value || !overEmptySpace(event)) {
        return;
    }
    event.preventDefault();

    if (carriesExternalFiles(event.dataTransfer)) {
        // Read before anything is awaited: the transfer is emptied when this handler returns.
        const dropped = readDrop(event.dataTransfer);
        fileDropTarget.value = undefined;
        await addDropped(home.id, await dropped);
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
    const title = containersById.get(dragged)?.title.trim() || "Untitled";
    await asOneGesture(
        outcome.link ? `Linked “${title}”` : `Moved “${title}”`,
        async () => {
            if (outcome.link) {
                const source = containersById.get(dragged);
                await linkContainer(source?.linkTo ?? dragged, home.id);
                return;
            }
            await moveContainer(dragged, home.id);
        },
        { offer: true }
    );
}
</script>

<template>
    <!--
        Three stacked trees (§6.2), in the order a person reads them: what they pinned, what is theirs,
        and what other people let them into. Each collapses to its header; the two at the ends carry a
        height somebody dragged and the files tree takes the rest. It is VS Code's arrangement, which
        is what a file tree in a panel is expected to be.
    -->
    <div ref="tree" class="flex min-h-0 flex-1 flex-col">
        <SidebarSection
            v-if="showFavourites"
            v-model:collapsed="favouritesCollapsed"
            title="Favourites"
            :count="favourites.length"
            :height="favouritesSize"
            :fill="favouritesFills"
            testid="favourites-section"
        >
            <FavouritesSection />
        </SidebarSection>

        <PanelResizer
            v-if="showFavourites && !favouritesCollapsed && favouritesSize !== undefined"
            side="top"
            :width="favouritesSize ?? 0"
            :max="600"
            :collapse-at="sectionMinHeight"
            label="Resize the favourites"
            testid="favourites-resizer"
            @resize="resizeFavourites"
        />

        <!-- No stored height: this is the section that takes whatever the other two leave. -->
        <SidebarSection v-model:collapsed="filesCollapsed" title="Files" :fill="filesFill" testid="files-section">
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
                            class="flex flex-1 flex-col gap-0.5 px-1.5 pt-1 pb-1.5"
                            :class="(droppingHere || droppingFilesHere) && 'rounded-md ring-1 ring-brand ring-inset'"
                            role="tree"
                            aria-label="Containers"
                            data-testid="container-tree"
                            :data-dropping="droppingHere || droppingFilesHere || undefined"
                            @dragover="onDragOver"
                            @dragleave="onDragLeave"
                            @drop="onDrop"
                            @click="clearMarksOnEmptySpace"
                            @keydown.escape="clearMarks"
                        >
                            <template v-if="topLevelPending">
                                <div
                                    v-for="placeholder in 3"
                                    :key="placeholder"
                                    class="flex items-center px-2"
                                    :style="{ height: `${rowBody}px` }"
                                >
                                    <Skeleton class="h-3 w-28" />
                                </div>
                            </template>

                            <SidebarRows :rows="rows" scope="tree" />

                            <p
                                v-if="!topLevelPending && topLevel.length === 0"
                                class="px-2 py-2 text-sm text-muted-foreground"
                            >
                                Nothing here yet. Right-click to add something.
                            </p>
                        </div>
                    </ContextMenuTrigger>

                    <!-- A panel at the bottom edge on a phone, as a row's menu is (`ContainerRow`): a long press on
                         the empty space is the same gesture as one on a row. -->
                    <ContextMenuContent
                        class="note-phone-sheet w-56"
                        data-testid="tree-menu"
                        @close-auto-focus="onCloseAutoFocus"
                        @pointer-down-outside="noClickThrough"
                    >
                        <ScrollArea
                            class="scroll-area-bounded"
                            style="--scroll-area-bound: var(--note-sheet-body, calc(70vh - 3rem))"
                        >
                            <ContextMenuSub>
                                <!-- `gap-2` because the sub-trigger, unlike the item, does not space its icon itself. -->
                                <ContextMenuSubTrigger class="gap-2" :disabled="!canEdit">
                                    <Plus class="size-4 text-muted-foreground" />
                                    New…
                                </ContextMenuSubTrigger>
                                <ContextMenuSubContent class="note-phone-sheet w-52">
                                    <ScrollArea
                                        class="scroll-area-bounded"
                                        style="--scroll-area-bound: var(--note-sheet-body, calc(70vh - 3rem))"
                                    >
                                        <!-- The colour is explicit for the reason `ContainerRow`'s copy of this
                                     menu explains: lucide's class names collide with the item's own
                                     "leave a coloured icon alone" selector. -->
                                        <ContextMenuItem
                                            v-for="descriptor in types"
                                            :key="descriptor.type"
                                            @select="createAtTopLevel(descriptor)"
                                        >
                                            <component
                                                :is="typeIcon(descriptor)"
                                                class="size-4 text-muted-foreground"
                                            />
                                            {{ descriptor.label }}
                                        </ContextMenuItem>
                                        <div
                                            v-if="types.length === 0"
                                            class="px-2 py-1.5 text-sm text-muted-foreground"
                                        >
                                            Nothing can be added here
                                        </div>
                                        <!-- A drop's other door, for a phone, which has no drag (`chooseFilesInto`). -->
                                        <ContextMenuSeparator />
                                        <ContextMenuItem
                                            data-testid="tree-menu-files"
                                            @select="homeContainer && chooseFilesInto(homeContainer.id)"
                                        >
                                            <Upload class="size-4 text-muted-foreground" />
                                            Files…
                                        </ContextMenuItem>
                                    </ScrollArea>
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
                        </ScrollArea>
                    </ContextMenuContent>
                </ContextMenu>
            </ScrollArea>
        </SidebarSection>

        <PanelResizer
            v-if="showShared && !sharedCollapsed && sharedSize !== undefined"
            side="bottom"
            :width="sharedSize ?? 0"
            :max="600"
            :collapse-at="sectionMinHeight"
            label="Resize what is shared with you"
            testid="shared-resizer"
            @resize="resizeShared"
        />

        <SidebarSection
            v-if="showShared"
            v-model:collapsed="sharedCollapsed"
            title="Shared with me"
            :count="sharedWithMe.length"
            :height="sharedSize"
            :fill="sharedFills"
            testid="shared-section"
        >
            <SharedSection />
        </SidebarSection>
    </div>
</template>
