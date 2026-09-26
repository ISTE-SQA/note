<script setup lang="ts">
import ImportBox from "../components/ImportBox.vue";
import { describeRow, matches, sortRows, typeFacets, type LibraryRow, type SortKey } from "../lib/library";
import { toBibtex } from "../lib/model";
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { ScrollArea } from "@note/ui/scroll-area";
import { everyChild } from "@note/plugin-api";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { registerShelf } from "../lib/shelves";
import { carriesFiles } from "../lib/files";
import { importBibtexFiles } from "../lib/import";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";
import { copyText } from "@note/ui/lib/clipboard";

/**
 * A library: the bibliography on the left, the source you are looking at on the right (§7.10).
 *
 * **Every row is free.** A source keeps its whole record in `container.config`, so one listing of this
 * container's children is the entire dataset — authors, year, venue, key, entry type. That is what
 * makes the search box filter as you type and the sort change with no round trip, and it is the
 * difference between this and a folder of mail, where a row costs a request.
 *
 * **The import box is the way in, behind a button.** Pasting a DOI is how a bibliography gets made
 * (JabRef's "new entry from ID", which is what §7.10's comparison is about), so Add is one click and
 * opens a box already focused — rather than a New… menu that would make you create an empty source
 * and then fill it. It is the same component the source's own view uses, pointed at this library
 * instead of at itself. What it is *not* is permanent furniture: a shelf is read far more often than
 * it is added to, and a two-line paste box above every listing is two lines of nothing most of the
 * time. It stays open once opened, because bibliographies arrive in handfuls.
 *
 * **The reader is mounted by the shell**, in a shadow root of its own, exactly as the mail list mounts
 * a conversation: this view does not import the source's editor, and gets the real thing — its form,
 * its file drops, its comment — rather than a second, poorer rendering of a record.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const sources = shallowRef<Container[]>([]);
const loading = ref(true);
const failure = ref("");
const copying = ref(false);

/** What this view is *doing*, kept in the view so splitting a pane does not reset it (ADR 0013). */
const query = props.ctx.view.ref("query", "");
const sort = props.ctx.view.ref<SortKey>("sort", "author");
const onlyType = props.ctx.view.ref<string | undefined>("onlyType", undefined);
const selected = props.ctx.view.ref<string | undefined>("selected", undefined);
const listWidth = props.ctx.view.ref("listWidth", 460);
/** Whether the import box is showing. In the view, so it survives a pane being split or restored. */
const adding = props.ctx.view.ref("adding", false);

const canEdit = computed(() => props.ctx.permission.value !== "view");

const rows = computed<LibraryRow[]>(() => sources.value.map(describeRow));
const facets = computed(() => typeFacets(rows.value));
const shown = computed(() => {
    const filtered = rows.value.filter(
        (row) => (!onlyType.value || (row.source.entryType || "misc") === onlyType.value) && matches(row, query.value)
    );
    return sortRows(filtered, sort.value);
});

/**
 * How many of {@link shown} are in the DOM, grown by {@link windowStep} as the reader nears the end.
 *
 * The shelf is still listed whole — the search box and the facets filter every source, and the
 * BibTeX copy takes all of {@link shown} — but drawing all of it put a row per source in the DOM, which
 * for a real bibliography is thousands. The same window the mail folder list draws (`MailList.vue`).
 */
const windowStep = 100;
const rendered = ref(windowStep);
const drawn = computed(() => shown.value.slice(0, rendered.value));
/** How close to the end of what is drawn, in pixels, before the next step is drawn. */
const growWithin = 800;

// A different filter or order is a different list, and it starts at its top.
watch([query, onlyType, sort], () => {
    rendered.value = windowStep;
    // Put there too: left scrolled down, the clamp to the shorter list fires a scroll near its end and
    // the window grows straight back (the same trap `MailList` names).
    if (scroller.value) {
        scroller.value.scrollTop = 0;
    }
});

/** Draws enough rows to include index `at`, with a step's worth after it. */
function drawThrough(at: number): void {
    rendered.value = Math.max(rendered.value, at + 1 + windowStep);
}

/** The scrolling box, which reka puts one level inside the `ScrollArea`. */
const scroller = computed(
    () => paneEl.value?.querySelector<HTMLElement>(".library-scroller > [data-slot=scroll-area-viewport]") ?? undefined
);

function onScroll(): void {
    const viewport = scroller.value;
    if (
        viewport &&
        rendered.value < shown.value.length &&
        viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < growWithin
    ) {
        rendered.value += windowStep;
    }
}

const sorts: { key: SortKey; label: string }[] = [
    { key: "author", label: "Author" },
    { key: "year", label: "Year" },
    { key: "title", label: "Title" },
    { key: "added", label: "Added" }
];

async function load(): Promise<void> {
    failure.value = "";
    try {
        const children = await everyChild(props.ctx.containers, props.ctx.containerId);
        sources.value = children.filter((item) => item.type === "literature");
        if (selected.value && !sources.value.some((item) => item.id === selected.value)) {
            selected.value = undefined;
        }
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        loading.value = false;
    }
}

/**
 * The whole shelf as one `.bib` file.
 *
 * In the order the list is currently showing, because that is the order the person looking at it
 * asked for — a bibliography exported alphabetically when the screen says "by year" is a surprise.
 */
async function copyBibtex(): Promise<void> {
    if (copying.value || shown.value.length === 0) {
        return;
    }
    copying.value = true;
    try {
        const text = shown.value.map((row) => toBibtex(row.source, row.title)).join("\n\n");
        if (await copyText(text)) {
            props.ctx.ui.toast(`${shown.value.length} ${shown.value.length === 1 ? "entry" : "entries"} copied`, {
                kind: "success"
            });
        } else {
            props.ctx.ui.toast("The clipboard is not available", { kind: "warning" });
        }
    } finally {
        copying.value = false;
    }
}

const importBox = useTemplateRef<InstanceType<typeof ImportBox>>("importBox");

/** Opens the box with the caret in it, or shuts it again. Either way the shelf below does not move. */
async function toggleAdding(force?: boolean): Promise<void> {
    adding.value = force ?? !adding.value;
    if (!adding.value) {
        return;
    }
    await nextTick();
    importBox.value?.focus();
}

// --- a .bib file from the desktop -----------------------------------------------------------------

/**
 * Whether a file is being dragged over the list.
 *
 * The shelf takes a `.bib` without the box being open first: somebody holding an export from JabRef or
 * Zotero already knows what they want, and Add → drop is a click that asks them nothing. The box
 * accepts the same drop, through the same `importBibtexFiles`, for whoever has it open anyway.
 */
const dropping = ref(false);

function onDragOver(event: DragEvent): void {
    if (!canEdit.value || !carriesFiles(event.dataTransfer)) {
        return;
    }
    // `types` says "Files" and nothing about which: a PDF is refused on drop, with a toast naming it,
    // rather than by a cursor that says no and does not say why.
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer!.dropEffect = "copy";
    dropping.value = true;
}

function onDragLeave(event: DragEvent): void {
    if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) {
        dropping.value = false;
    }
}

async function onDrop(event: DragEvent): Promise<void> {
    dropping.value = false;
    if (!canEdit.value || !carriesFiles(event.dataTransfer)) {
        return;
    }
    // Both: without `preventDefault` the browser opens the file in place of the application, and the
    // shell around this view has drop handlers of its own.
    event.preventDefault();
    event.stopPropagation();
    const ids = await importBibtexFiles(props.ctx, [...(event.dataTransfer?.files ?? [])], props.ctx.containerId);
    if (ids.length > 0) {
        created(ids);
    }
}

function created(ids: string[]): void {
    void load();
    // Straight to what was just imported: the citation arrived from a lookup and is the one thing
    // worth checking before moving on.
    if (ids[0]) {
        selected.value = ids[0];
    }
}

// --- the reading pane -------------------------------------------------------------------------------

/**
 * Below this the pane has room for one column, and a source is read over the list rather than beside
 * it — the way `MailList` reads a conversation on a narrow pane, with a back arrow to the list.
 */
const SPLIT_AT = 860;
const MIN_LIST = 320;
const MIN_READER = 380;
const STEP = 24;

const paneEl = ref<HTMLElement>();
const paneWidth = ref(0);
const readerEl = ref<HTMLElement>();

const canSplit = computed(() => paneWidth.value >= SPLIT_AT);
const reading = computed(() => selected.value);
/** One column: the source, when there is one, drawn over the list instead of beside it. */
const stacked = computed(() => !canSplit.value && reading.value !== undefined);
/** Two columns: the list at its own width, the source beside it. */
const besides = computed(() => canSplit.value && reading.value !== undefined);

function open(row: LibraryRow): void {
    selected.value = row.container.id;
}

/** The source being read, as its row says it — which follows a rename, since the list reloads on one. */
const readingTitle = computed(() => {
    const row = rows.value.find((entry) => entry.container.id === reading.value);
    return row ? row.title || "Untitled source" : "";
});

function closeReader(): void {
    selected.value = undefined;
}

/**
 * Back, from a source read on its own, goes to the list — the reader's arrow, `Alt+←` or the mouse's
 * (`ui.backStep`), for exactly as long as the list is covered.
 */
let withdrawBack: (() => void) | undefined;
watch(
    stacked,
    (one) => {
        withdrawBack?.();
        withdrawBack = one ? props.ctx.ui.backStep?.("the library", closeReader) : undefined;
    },
    { immediate: true }
);
onBeforeUnmount(() => withdrawBack?.());

/**
 * Showing a source somebody found with `Ctrl+F` (ADR 0059).
 *
 * The one thing the container type cannot do from outside: **the list is already filtered**, by the
 * box above it and by the type facet beside it, so a source that matched the panel's search may not
 * be on screen at all. Clearing the filter is right only when it is what is hiding the row — a shelf
 * narrowed to `article` and a search that found the article in it should stay narrowed.
 *
 * `false` for a source that is not on this shelf, which sends the shell off to open it in a tab.
 */
onBeforeUnmount(
    registerShelf(props.ctx, {
        show(sourceId) {
            if (!sources.value.some((source) => source.id === sourceId)) {
                return false;
            }
            if (!shown.value.some((row) => row.container.id === sourceId)) {
                query.value = "";
                onlyType.value = undefined;
            }
            selected.value = sourceId;
            void (async () => {
                // After the filter's own reset of the window has run, or it would undo this.
                await nextTick();
                // Only a drawn row can be scrolled to, and a hit is as likely to be the last source as the first.
                drawThrough(shown.value.findIndex((row) => row.container.id === sourceId));
                await nextTick();
                paneEl.value
                    ?.querySelector<HTMLElement>(`[data-source="${sourceId}"]`)
                    ?.scrollIntoView({ block: "nearest" });
            })();
            return true;
        }
    })
);

/**
 * Mounting and unmounting the source beside the list.
 *
 * `mode: "full"` rather than `embed`: a literature container drawn as an embed is a one-line citation
 * (`CitationEmbed`), which is right in a sentence and useless as a reading pane. What is wanted here
 * is the record itself — the form, the file drops, the comment — which is what the type draws when it
 * is the page.
 *
 * Guarded by a generation counter because `ui.embed` is async and somebody clicking down a list is
 * faster than it resolves: without it two quick clicks can settle in the order they finished rather
 * than the order they were made.
 */
let disposeReader: (() => void) | undefined;
let readerGeneration = 0;

async function mountReader(containerId: string | undefined): Promise<void> {
    const mine = ++readerGeneration;
    disposeReader?.();
    disposeReader = undefined;
    if (!containerId) {
        return;
    }
    await nextTick();
    const element = readerEl.value;
    if (!element || mine !== readerGeneration) {
        return;
    }
    // `chrome: "none"`: this pane draws its own header, with the citation in the same strip as the
    // controls. The shell's caption underneath it would be the title a second time.
    const dispose = await props.ctx.ui.embed(containerId, element, { mode: "full", chrome: "none" });
    if (mine === readerGeneration) {
        disposeReader = dispose;
    } else {
        dispose();
    }
}

watch(reading, (containerId) => void mountReader(containerId));

onBeforeUnmount(() => {
    readerGeneration += 1;
    disposeReader?.();
    disposeReader = undefined;
});

// --- the separator ----------------------------------------------------------------------------------

const dragging = ref(false);

function clampWidth(px: number): number {
    const room = paneWidth.value || px + MIN_READER;
    return Math.max(MIN_LIST, Math.min(px, room - MIN_READER));
}

function startResize(event: PointerEvent): void {
    const handle = event.currentTarget as HTMLElement;
    const startX = event.clientX;
    const startWidth = listWidth.value;
    handle.setPointerCapture(event.pointerId);
    dragging.value = true;

    const move = (moved: PointerEvent): void => {
        listWidth.value = clampWidth(startWidth + (moved.clientX - startX));
    };
    const stop = (): void => {
        dragging.value = false;
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", stop);
        handle.removeEventListener("pointercancel", stop);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
    event.preventDefault();
}

/** The keyboard half of the same control: a separator nobody can reach with a key is not a control. */
function nudge(by: number): void {
    listWidth.value = clampWidth(listWidth.value + by);
}

onMounted(() => {
    void load();

    const stop = props.ctx.containers.onChanged((event) => {
        // Drawn from containers, not from their text: a document settling is nothing to redraw (ADR 0219).
        if (event.change === "content") {
            return;
        }
        // A source added, removed or re-titled here. Changes *inside* a source — a PDF attached, the
        // comment written — are the reader's business and must not redraw the shelf.
        if (event.parentId === props.ctx.containerId || sources.value.some((item) => item.id === event.containerId)) {
            void load();
        }
    });
    props.ctx.onDispose(stop);

    const observer = new ResizeObserver((entries) => {
        paneWidth.value = entries[0]?.contentRect.width ?? 0;
    });
    if (paneEl.value) {
        paneWidth.value = paneEl.value.getBoundingClientRect().width;
        observer.observe(paneEl.value);
    }
    props.ctx.onDispose(() => observer.disconnect());
});

/**
 * One control for both rows. Sorting and filtering are different questions, but they are asked the
 * same way — a word you press — and giving them two appearances would say they are not.
 */
const chip =
    "inline-flex cursor-pointer items-center gap-[0.3rem] rounded-full border border-transparent bg-none px-2 py-[0.15rem] text-[0.8125rem] text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring data-[selected]:border-border data-[selected]:bg-accent data-[selected]:font-semibold data-[selected]:text-foreground";
</script>

<template>
    <div
        ref="paneEl"
        class="relative flex h-full min-h-0 bg-background text-[0.875rem] text-foreground"
        :data-split="besides ? '' : undefined"
        :data-stacked="stacked ? '' : undefined"
        data-slot="literature-library"
    >
        <!--
            A column: the search bar above, and the scroller under it. The bar used to be `sticky`
            inside the scroller, which kept it in place but ran the scrollbar through it too, from the
            top of the pane rather than along the rows it scrolls.

            The width is the column's and the padding is the content's: padding on a `ScrollArea`
            would inset the bar as well as the rows.
        -->
        <!--
            The drop target for a `.bib` is this column and not the pane: the source beside it is
            another container's view, whose own drop attaches a PDF, and its events bubble out
            through this element's parent.
        -->
        <div
            class="flex min-h-0 min-w-0 flex-1 flex-col"
            :class="dropping && 'outline-2 -outline-offset-4 outline-primary outline-dashed'"
            :style="besides ? { flex: `0 0 ${listWidth}px` } : undefined"
            :inert="stacked || undefined"
            data-slot="library-column"
            :data-dropping="dropping || undefined"
            @dragover="onDragOver"
            @dragleave="onDragLeave"
            @drop="onDrop"
        >
            <!--
                Outside the scroller. It filters the list under it, so it has to be reachable from
                wherever in that list somebody has got to.
            -->
            <header class="flex flex-none items-center gap-2 bg-background px-5 pt-4 pb-2" data-slot="library-bar">
                <Input
                    v-model="query"
                    class="h-8 min-w-0 flex-1"
                    type="search"
                    placeholder="Search this library"
                    aria-label="Search this library"
                />
                <span class="flex-none whitespace-nowrap text-muted-foreground tabular-nums select-none">
                    {{ shown.length }}<template v-if="shown.length !== rows.length"> of {{ rows.length }}</template>
                </span>
                <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    :disabled="copying || shown.length === 0"
                    data-tip="Copy every entry shown as one .bib file"
                    @click="copyBibtex"
                >
                    BibTeX
                </Button>
                <Button
                    v-if="canEdit"
                    size="sm"
                    type="button"
                    class="data-[selected]:bg-brand data-[selected]:brightness-[0.94]"
                    :data-selected="adding || undefined"
                    :aria-expanded="adding"
                    data-tip="Paste a DOI, an arXiv id, an ISBN, a link or BibTeX"
                    @click="toggleAdding()"
                >
                    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                        <path
                            d="M12 5v14M5 12h14"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                        />
                    </svg>
                    Add
                </Button>
            </header>

            <ScrollArea class="library-scroller min-h-0 flex-1" @scroll.capture="onScroll">
                <div class="library-list flex flex-col gap-2.5 px-5 pt-2.5 pb-8">
                    <!-- The way in. Pointed at this library, so what it looks up becomes a source here. -->
                    <ImportBox
                        v-if="canEdit && adding"
                        ref="importBox"
                        :ctx="ctx"
                        dense
                        closable
                        class="max-w-[44rem] flex-none"
                        :create-in="ctx.containerId"
                        @created="created"
                        @close="toggleAdding(false)"
                    />

                    <!--
                Two rows of controls and no more. Sorting is four words rather than a select, because a
                select hides three of the four answers behind a click and there is room for all of them;
                the type facets are the one useful cut of a bibliography and carry their own counts, so
                the shelf says what is on it before anything is filtered.
            -->
                    <div class="flex flex-none flex-col gap-1.5">
                        <div class="flex flex-wrap items-center gap-1" role="group" aria-label="Sort by">
                            <span class="mr-0.5 text-muted-foreground select-none">Sort</span>
                            <button
                                v-for="option in sorts"
                                :key="option.key"
                                :class="chip"
                                type="button"
                                :data-selected="sort === option.key || undefined"
                                :aria-pressed="sort === option.key"
                                @click="sort = option.key"
                            >
                                {{ option.label }}
                            </button>
                        </div>
                        <div
                            v-if="facets.length > 1"
                            class="flex flex-wrap items-center gap-1"
                            role="group"
                            aria-label="Filter by entry type"
                        >
                            <button
                                :class="chip"
                                type="button"
                                :data-selected="!onlyType || undefined"
                                :aria-pressed="!onlyType"
                                @click="onlyType = undefined"
                            >
                                All
                            </button>
                            <button
                                v-for="facet in facets"
                                :key="facet.type"
                                :class="chip"
                                type="button"
                                :data-selected="onlyType === facet.type || undefined"
                                :aria-pressed="onlyType === facet.type"
                                @click="onlyType = onlyType === facet.type ? undefined : facet.type"
                            >
                                {{ facet.type }}
                                <span class="font-normal text-muted-foreground tabular-nums">{{ facet.count }}</span>
                            </button>
                        </div>
                    </div>

                    <p v-if="failure" class="mx-[0.6rem] my-2 text-destructive">{{ failure }}</p>
                    <p v-else-if="loading" class="mx-[0.6rem] my-2 text-muted-foreground select-none">Loading…</p>
                    <p v-else-if="rows.length === 0" class="mx-[0.6rem] my-2 text-muted-foreground select-none">
                        Nothing on this shelf yet.
                        <template v-if="canEdit">
                            <button
                                class="cursor-pointer border-0 bg-none p-0 text-brand underline underline-offset-2"
                                type="button"
                                @click="toggleAdding(true)"
                            >
                                Add a source
                            </button>
                            and a DOI, an arXiv id, an ISBN, a link or a BibTeX entry becomes one here — or drop a .bib
                            file on this list.
                        </template>
                    </p>
                    <p v-else-if="shown.length === 0" class="mx-[0.6rem] my-2 text-muted-foreground">
                        Nothing here matches that.
                    </p>

                    <ul v-else class="flex flex-col [&>li+li]:border-t [&>li+li]:border-border">
                        <li v-for="row in drawn" :key="row.container.id">
                            <button
                                class="flex w-full cursor-pointer flex-col gap-[0.1rem] rounded-md border-0 px-[0.6rem] py-2 text-start hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring data-[selected]:bg-accent"
                                type="button"
                                :data-source="row.container.id"
                                :data-selected="row.container.id === reading || undefined"
                                :aria-current="row.container.id === reading ? 'true' : undefined"
                                @click="open(row)"
                            >
                                <span class="flex items-baseline gap-2">
                                    <span class="min-w-0 flex-1 truncate font-semibold">{{
                                        row.authors || "Unattributed"
                                    }}</span>
                                    <span v-if="row.year" class="flex-none text-muted-foreground tabular-nums">{{
                                        row.year
                                    }}</span>
                                </span>
                                <span class="line-clamp-2">{{ row.title || "Untitled source" }}</span>
                                <span
                                    class="flex min-w-0 items-baseline gap-[0.4rem] text-[0.8125rem] text-muted-foreground [&>:first-child]:before:m-0 [&>:first-child]:before:content-none"
                                >
                                    <span v-if="row.venue" class="truncate">{{ row.venue }}</span>
                                    <span class="before:mr-[0.4rem] before:content-['·']">{{
                                        row.source.entryType || "misc"
                                    }}</span>
                                    <span
                                        v-if="row.source.citationKey"
                                        class="font-mono whitespace-nowrap before:mr-[0.4rem] before:content-['·']"
                                        >{{ row.source.citationKey }}</span
                                    >
                                </span>
                            </button>
                        </li>
                    </ul>
                </div>
            </ScrollArea>
        </div>

        <div
            v-if="besides"
            class="note-resizer"
            :data-dragging="dragging || undefined"
            role="separator"
            aria-orientation="vertical"
            :aria-valuenow="Math.round(listWidth)"
            aria-label="Resize the bibliography"
            tabindex="0"
            @pointerdown="startResize"
            @keydown.left.prevent="nudge(-STEP)"
            @keydown.right.prevent="nudge(STEP)"
        ></div>

        <!-- In one column it covers the list rather than replacing it, so the list underneath keeps its
             scroll offset and its filter for when back uncovers it. -->
        <section
            v-if="reading"
            class="flex min-h-0 min-w-0 flex-1 flex-col"
            :class="stacked && 'absolute inset-0 z-10 bg-background'"
            aria-label="Selected source"
        >
            <!--
                The source's name, beside the way back and the way out — what the strip is about, as
                the mail reader's subject is. The view below still opens with the title as an editable
                field, because that is how a record is renamed; this is the label, one line and quiet,
                and it follows a rename.
            -->
            <header
                class="flex flex-none items-center gap-2 border-b border-border py-1.5 pr-2"
                :class="stacked ? 'pl-1' : 'pl-[0.9rem]'"
            >
                <!-- In one column the way out is back to the list, and it sits where back always does. -->
                <Button
                    v-if="stacked"
                    variant="ghost"
                    size="icon"
                    class="size-8 flex-none text-muted-foreground"
                    type="button"
                    aria-label="Back to the library"
                    data-tip="Back to the library"
                    data-testid="library-reader-back"
                    @click="closeReader"
                >
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                        <path
                            d="m12 19-7-7 7-7M19 12H5"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                    </svg>
                </Button>
                <span
                    class="min-w-0 flex-1 truncate font-semibold"
                    :data-tip="readingTitle"
                    data-testid="library-reader-title"
                    >{{ readingTitle }}</span
                >
                <Button
                    variant="ghost"
                    size="icon"
                    class="size-8 text-muted-foreground"
                    type="button"
                    aria-label="Open this source in a tab"
                    data-tip="Open in a tab"
                    @click="ctx.ui.open(reading!)"
                >
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                        <path
                            d="M14 3h7v7M21 3l-9 9M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                    </svg>
                </Button>
                <Button
                    v-if="!stacked"
                    variant="ghost"
                    size="icon"
                    class="size-8 text-muted-foreground"
                    type="button"
                    aria-label="Close this source"
                    data-tip="Close"
                    @click="closeReader"
                >
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                        <path
                            d="M18 6 6 18M6 6l12 12"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                        />
                    </svg>
                </Button>
            </header>
            <div ref="readerEl" class="min-h-0 flex-1 overflow-hidden"></div>
        </section>
    </div>
</template>
