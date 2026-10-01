<script setup lang="ts">
import ImportBox from "../components/ImportBox.vue";
import {
    describeRow,
    matches,
    naturalDirection,
    sortRows,
    typeFacets,
    type LibraryRow,
    type SortDirection,
    type SortKey
} from "../lib/library";
import { entryLabel, hasAuthor, toBibtex } from "../lib/model";
import { provideHost, type SourceControls } from "../lib/host";
import { Button } from "@note/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuTrigger
} from "@note/ui/dropdown-menu";
import { ArrowLeft, Check, ChevronDown, ExternalLink, Pencil, Plus, X } from "@lucide/vue";
import { ListSearch, ListSort, type SortField } from "@note/ui/container-list";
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

/** What this view is *doing*, kept in the view so splitting a pane does not reset it (ADR 0008). */
const query = props.ctx.view.ref("query", "");
const sort = props.ctx.view.ref<SortKey>("sort", "author");
const direction = props.ctx.view.ref<SortDirection>("direction", naturalDirection[sort.value]);
// A field chosen anew reads its own way round first — a year newest first, a name A to Z — and the
// button beside it flips from there.
watch(sort, (key) => (direction.value = naturalDirection[key]));
const onlyType = props.ctx.view.ref<string | undefined>("onlyType", undefined);
/** One author's papers, chosen from a source's byline (`lib/host.ts`). Matched by `hasAuthor`, not by text. */
const onlyAuthor = props.ctx.view.ref<string | undefined>("onlyAuthor", undefined);
const selected = props.ctx.view.ref<string | undefined>("selected", undefined);
const listWidth = props.ctx.view.ref("listWidth", 460);
/** Whether the import box is showing. In the view, so it survives a pane being split or restored. */
const adding = props.ctx.view.ref("adding", false);

const canEdit = computed(() => props.ctx.permission.value !== "view");

const rows = computed<LibraryRow[]>(() => sources.value.map(describeRow));
const facets = computed(() => typeFacets(rows.value));
const shown = computed(() => {
    const filtered = rows.value.filter(
        (row) =>
            (!onlyType.value || (row.source.entryType || "misc") === onlyType.value) &&
            (!onlyAuthor.value || hasAuthor(row.source.fields.author ?? "", onlyAuthor.value)) &&
            matches(row, query.value)
    );
    return sortRows(filtered, sort.value, direction.value);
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
watch([query, onlyType, onlyAuthor, sort, direction], () => {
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

/** The shell's own sort control (`ListSort`), given a bibliography's fields instead of a folder's. */
const sortFields: Record<SortKey, SortField> = {
    author: { label: "Author", asc: "A to Z", desc: "Z to A" },
    year: { label: "Year", asc: "Oldest first", desc: "Newest first" },
    title: { label: "Title", asc: "A to Z", desc: "Z to A" },
    added: { label: "Added", asc: "Oldest first", desc: "Newest first" }
};

/** The type menu's model: reka's radio group wants a string, and "" is "every type". */
const typeChoice = computed({
    get: () => onlyType.value ?? "",
    set: (value: string) => (onlyType.value = value || undefined)
});
const typeName = (type: string): string => entryLabel(type) || type;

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
    // The box is at the top of the list, which may be scrolled a long way from it.
    scroller.value?.scrollTo({ top: 0 });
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
/**
 * Add as a floating button, the way mail writes a new mail on a narrow pane: the one row above the
 * list has a search field, a sort and a direction to hold, and on a phone a labelled button took the
 * search field down to a few letters. Not while a source covers the list, which is not where Add is.
 */
const fab = computed(() => canEdit.value && !canSplit.value && !stacked.value);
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

// --- the controls over the source's title row ------------------------------------------------------

/** The source's Edit and Done, drawn in this view's group beside open and close (`lib/host.ts`). */
const adopted = shallowRef<SourceControls>();
const editIcon = computed(() => Boolean(adopted.value?.canEdit.value && !adopted.value.editing.value));
const doneButton = computed(() => Boolean(adopted.value?.editing.value && adopted.value.canFinish.value));

/** The group, measured: Done is a labelled button, and its width is the font's business. */
const controlsEl = ref<HTMLElement>();
const controlsWidth = ref(0);

/**
 * The geometry, in px, of what floats over the source's title row.
 *
 * Measured from the source's content edge, which is its `px-5` in from the pane; the group sits at
 * `right-2`, its icons are `size-8` with a `gap-0.5`, and `air` is the room left between the title and
 * the nearest button. In rem and multiplied out, so a reader with a larger default font still gets a
 * title that stops short of the buttons.
 */
const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
const ICON = 2 * rem;
const GAP = 0.125 * rem;
const EDGE = 0.5 * rem;
const AIR = 0.75 * rem;
const PAD = 1.25 * rem;

const iconCount = computed(() => (stacked.value ? 1 : 2) + (editIcon.value ? 1 : 0));
const rowInset = computed(() => {
    const group = doneButton.value ? controlsWidth.value : iconCount.value * ICON + (iconCount.value - 1) * GAP;
    return group + EDGE + AIR - PAD;
});
const columnInset = ICON + EDGE + AIR - PAD;
const startInset = computed(() => (stacked.value ? 2.5 * rem : 0));

/**
 * Whether the icons stand in a column rather than a row: when the title would wrap beside the row.
 *
 * Decided against the **row's** room, not against whatever the title has now — in a column it has
 * more, and a title that fits there would put the icons back in a row, where it would not fit, and the
 * two would take turns for ever. Never while editing: the form's title is one line in a box.
 */
const controlsColumn = computed(() => {
    const controls = adopted.value;
    if (!controls || controls.editing.value || iconCount.value < 2) {
        return false;
    }
    const { title, row } = controls.fit.value;
    return title > 0 && row > 0 && title > row - startInset.value - rowInset.value + 0.5;
});

/**
 * Read by the source: `--reader-inset-*` is how much of its title row to leave, and
 * `--reader-gutter-end` how much of its whole header — a column of icons is taller than one line, and
 * the authors under the title would otherwise run beneath it.
 */
const readerInsets = computed(() => ({
    "--reader-inset-start": `${startInset.value}px`,
    "--reader-inset-end": `${controlsColumn.value ? 0 : rowInset.value}px`,
    "--reader-gutter-end": `${controlsColumn.value ? columnInset : 0}px`
}));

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
                onlyAuthor.value = undefined;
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

// `immediate`: the selection is kept in the view, so a library that opens with one — reloaded, or
// remounted by the shell for a phone's layout — has a source to show before anything changes, and
// without it the reading pane came up as an empty box under the source's name.
watch(reading, (containerId) => void mountReader(containerId), { immediate: true });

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

    // The source in the reading pane asks whether it is in a library; this is the answer. A name in
    // its byline narrows the shelf — and on one column, where the source covers the list, uncovers it.
    if (paneEl.value) {
        props.ctx.onDispose(
            provideHost(paneEl.value, {
                showAuthor(name) {
                    onlyAuthor.value = name;
                    if (stacked.value) {
                        closeReader();
                    }
                },
                adopt(controls) {
                    adopted.value = controls;
                    return () => {
                        if (adopted.value === controls) {
                            adopted.value = undefined;
                        }
                    };
                }
            })
        );
    }

    const stop = props.ctx.containers.onChanged((event) => {
        // Drawn from containers, not from their text: a document settling is nothing to redraw (ADR 0135).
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

    // The group comes and goes with the reading pane, so it is watched for as long as it is there.
    const groupObserver = new ResizeObserver((entries) => {
        controlsWidth.value = entries[0]?.borderBoxSize?.[0]?.inlineSize ?? entries[0]?.contentRect.width ?? 0;
    });
    watch(
        controlsEl,
        (element, previous) => {
            if (previous) {
                groupObserver.unobserve(previous);
            }
            if (element) {
                groupObserver.observe(element);
            }
        },
        { immediate: true }
    );
    props.ctx.onDispose(() => groupObserver.disconnect());

    const observer = new ResizeObserver((entries) => {
        paneWidth.value = entries[0]?.contentRect.width ?? 0;
    });
    if (paneEl.value) {
        paneWidth.value = paneEl.value.getBoundingClientRect().width;
        observer.observe(paneEl.value);
    }
    props.ctx.onDispose(() => observer.disconnect());
});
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
            :class="dropping && 'rounded-md outline-1 -outline-offset-1 outline-brand'"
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
            <!--
                Two lines: what you type and how the list is ordered, as every listing in the shell has
                them (`@note/ui/container-list` — the same search field and the same sort, given this
                list's fields), then how the list is cut.
            -->
            <header
                class="flex flex-none flex-col gap-1 border-b border-border bg-background px-5 pt-3 pb-1.5"
                data-slot="library-bar"
            >
                <div class="flex items-center gap-1">
                    <ListSearch
                        v-model="query"
                        class="min-w-0 flex-1"
                        placeholder="Search this library"
                        :show-count="false"
                    />
                    <ListSort v-model:sort="sort" v-model:direction="direction" :fields="sortFields" />
                    <!-- Beside the list only; a pane too narrow for that gets the floating button below. -->
                    <Button
                        v-if="canEdit && canSplit"
                        size="sm"
                        type="button"
                        class="ml-1 data-[selected]:bg-brand data-[selected]:brightness-[0.94]"
                        :data-selected="adding || undefined"
                        :aria-expanded="adding"
                        data-tip="Paste a DOI, an arXiv id, an ISBN, a link or BibTeX"
                        @click="toggleAdding()"
                    >
                        <Plus class="size-3.5" aria-hidden="true" />
                        Add
                    </Button>
                </div>
                <div class="flex min-w-0 flex-wrap items-center gap-1 text-xs">
                    <span class="mr-1 whitespace-nowrap text-muted-foreground tabular-nums select-none">
                        <template v-if="shown.length !== rows.length">{{ shown.length }} of </template>{{ rows.length }}
                        {{ rows.length === 1 ? "source" : "sources" }}
                    </span>

                    <!-- The one useful cut of a bibliography, with its counts, so the shelf says what is on it. -->
                    <DropdownMenu v-if="facets.length > 1">
                        <DropdownMenuTrigger as-child>
                            <Button
                                variant="ghost"
                                size="sm"
                                type="button"
                                class="h-7 gap-1 px-2 text-xs font-normal text-muted-foreground hover:text-foreground data-[selected]:bg-accent data-[selected]:text-foreground"
                                :data-selected="onlyType || undefined"
                                aria-label="Filter by entry type"
                                data-testid="library-type"
                            >
                                {{ onlyType ? typeName(onlyType) : "All types" }}
                                <ChevronDown class="size-3 text-muted-foreground" aria-hidden="true" />
                            </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" class="w-56">
                            <DropdownMenuRadioGroup v-model="typeChoice">
                                <DropdownMenuRadioItem value="">
                                    All types
                                    <span class="ml-auto text-muted-foreground tabular-nums">{{ rows.length }}</span>
                                </DropdownMenuRadioItem>
                                <DropdownMenuRadioItem v-for="facet in facets" :key="facet.type" :value="facet.type">
                                    {{ typeName(facet.type) }}
                                    <span class="ml-auto text-muted-foreground tabular-nums">{{ facet.count }}</span>
                                </DropdownMenuRadioItem>
                            </DropdownMenuRadioGroup>
                        </DropdownMenuContent>
                    </DropdownMenu>

                    <!-- Set from a source's byline; says what is hiding the rest of the shelf, and undoes it. -->
                    <span
                        v-if="onlyAuthor"
                        class="inline-flex h-7 min-w-0 items-center gap-1 rounded-md bg-accent pr-0.5 pl-2 text-xs text-accent-foreground"
                        data-testid="library-author"
                    >
                        <span class="truncate">by {{ onlyAuthor }}</span>
                        <button
                            class="inline-flex size-6 flex-none cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground hover:text-foreground"
                            type="button"
                            :aria-label="`Show every author, not only ${onlyAuthor}`"
                            data-tip="Show every author"
                            @click="onlyAuthor = undefined"
                        >
                            <X class="size-3.5" aria-hidden="true" />
                        </button>
                    </span>

                    <!--
                        Not on a phone: a whole bibliography on a phone's clipboard has nowhere to go —
                        nobody runs LaTeX there — and the row is short of room. `data-phone` is the
                        shell's, on the shadow host this view is mounted in (`ContainerHost`). A single entry's
                        BibTeX is still on the source's own page.
                    -->
                    <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        class="ml-auto h-7 px-2 text-xs font-normal text-muted-foreground hover:text-foreground [:host([data-phone])_&]:hidden"
                        :disabled="copying || shown.length === 0"
                        data-tip="Copy every entry shown as one .bib file"
                        @click="copyBibtex"
                    >
                        Copy BibTeX
                    </Button>
                </div>
            </header>

            <ScrollArea class="library-scroller min-h-0 flex-1" @scroll.capture="onScroll">
                <div class="library-list flex flex-col gap-2.5 px-5 pt-2.5" :class="fab ? 'pb-24' : 'pb-8'">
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
                                <!-- Title first: a shelf is scanned for the paper, and the authors say whose. -->
                                <span class="line-clamp-2 font-semibold">{{ row.title || "Untitled source" }}</span>
                                <span class="flex items-baseline gap-2 text-[0.8125rem]">
                                    <span class="min-w-0 flex-1 truncate">{{ row.authors || "Unattributed" }}</span>
                                    <span v-if="row.year" class="flex-none text-muted-foreground tabular-nums">{{
                                        row.year
                                    }}</span>
                                </span>
                                <span
                                    class="flex min-w-0 items-baseline gap-[0.4rem] text-[0.75rem] text-muted-foreground [&>:first-child]:before:m-0 [&>:first-child]:before:content-none"
                                >
                                    <span v-if="row.venue" class="truncate italic">{{ row.venue }}</span>
                                    <span class="whitespace-nowrap before:mr-[0.4rem] before:content-['·']">{{
                                        typeName(row.source.entryType || "misc")
                                    }}</span>
                                    <span
                                        v-if="row.source.citationKey"
                                        class="truncate font-mono before:mr-[0.4rem] before:content-['·']"
                                        >{{ row.source.citationKey }}</span
                                    >
                                </span>
                            </button>
                        </li>
                    </ul>
                </div>
            </ScrollArea>
        </div>

        <button
            v-if="fab"
            type="button"
            class="absolute right-4 bottom-4 z-20 flex size-14 cursor-pointer items-center justify-center rounded-2xl border-0 bg-[var(--brand,var(--primary))] text-[var(--brand-foreground,var(--primary-foreground))] shadow-lg transition-colors hover:bg-[color-mix(in_oklab,var(--brand,var(--primary))_88%,black)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            :aria-expanded="adding"
            aria-label="Add a source"
            data-tip="Paste a DOI, an arXiv id, an ISBN, a link or BibTeX"
            data-tip-side="left"
            data-testid="library-add-fab"
            @click="toggleAdding()"
        >
            <Plus class="size-6" aria-hidden="true" />
        </button>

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
            :class="stacked ? 'absolute inset-0 z-10 bg-background' : 'relative'"
            :aria-label="readingTitle || 'Selected source'"
            data-slot="library-reader"
        >
            <!--
                The way back and the way out, **in the source's own title row** rather than in a bar of
                their own above it. They float over the top of the pane, and the pane tells the source
                how much of that row they take (`--reader-inset-*`, below): custom properties inherit
                into the source's shadow root, so its title wraps short of the buttons without either
                view knowing how the other is drawn. A bar of their own was a full row holding two icons,
                with the title it belonged to one row further down.

                `top-5` is the source's own top padding (`LiteratureView`'s `pt-5`), so these and the
                source's Edit — a 2rem icon button at the top of the same row — share one top edge and
                line up exactly; the source pads its title to centre the first line on that height.
            -->
            <div v-if="stacked" class="absolute top-5 left-2 z-10">
                <!-- In one column the way out is back to the list, and it sits where back always does. -->
                <Button
                    variant="ghost"
                    size="icon"
                    class="size-8 bg-background/90 text-muted-foreground"
                    type="button"
                    aria-label="Back to the library"
                    data-tip="Back to the library"
                    data-testid="library-reader-back"
                    @click="closeReader"
                >
                    <ArrowLeft class="size-4" aria-hidden="true" />
                </Button>
            </div>
            <!--
                One group for every icon over the title: the source's Edit (adopted, `lib/host.ts`), open,
                close. A row beside a title that fits; a column, reversed so that the corner keeps the
                button nearest it, beside one that would wrap.
            -->
            <div
                ref="controlsEl"
                class="absolute top-5 right-2 z-10 flex items-center gap-0.5 rounded-md bg-background/90"
                :class="controlsColumn ? 'flex-col-reverse' : 'flex-row'"
                :data-column="controlsColumn || undefined"
                data-slot="library-reader-controls"
            >
                <Button
                    v-if="editIcon"
                    variant="ghost"
                    size="icon"
                    class="size-8 text-muted-foreground"
                    type="button"
                    aria-label="Edit"
                    data-tip="Edit this record"
                    data-testid="source-edit"
                    @click="adopted!.edit()"
                >
                    <Pencil class="size-4" aria-hidden="true" />
                </Button>
                <Button
                    v-else-if="doneButton"
                    size="sm"
                    type="button"
                    class="mr-0.5"
                    data-tip="Back to reading (Esc). Changes are saved as you type."
                    data-testid="source-done"
                    @click="adopted!.done()"
                >
                    <Check class="size-3.5" aria-hidden="true" />
                    Done
                </Button>
                <Button
                    variant="ghost"
                    size="icon"
                    class="size-8 text-muted-foreground"
                    type="button"
                    aria-label="Open this source in a tab"
                    data-tip="Open in a tab"
                    @click="ctx.ui.open(reading!)"
                >
                    <ExternalLink class="size-4" aria-hidden="true" />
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
                    <X class="size-4" aria-hidden="true" />
                </Button>
            </div>
            <div ref="readerEl" class="min-h-0 flex-1 overflow-hidden" :style="readerInsets"></div>
        </section>
    </div>
</template>
