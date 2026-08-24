<script lang="ts">
/**
 * Every reader open in this tab, shared by all instances of this component — the plugin bundle is
 * loaded once and mounted many times, so module scope is exactly "the whole shell".
 *
 * It exists for one question, asked in `addressed()` below: when Ctrl+F arrives, is it for me?
 */
const readers = new Set<() => HTMLElement | undefined>();
</script>

<script setup lang="ts">
import PdfPage from "./PdfPage.vue";
import { ScrollArea, ScrollBar } from "@note/ui/scroll-area";
import { openPdf, type PDFDocumentProxy } from "../lib/pdf";
import { findMatches, joinTextItems } from "../lib/pdf-search";
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, Maximize2, Search, X, ZoomIn, ZoomOut } from "@lucide/vue";
import {
    computed,
    nextTick,
    onBeforeUnmount,
    onMounted,
    ref,
    shallowRef,
    useTemplateRef,
    watch,
    type ComponentPublicInstance
} from "vue";

/**
 * A PDF, as a reader rather than as a slide projector.
 *
 * There is no `<iframe>` and no `<embed>` here, and there will not be one: the shell's CSP says
 * `frame-src 'none'` precisely so that a plugin cannot put a browsing context on the page, and the
 * browser's built-in PDF viewer is a browsing context. Everything a reader expects has to be built,
 * and the volz-tool had already built it, so this is a port of that reader adapted to Note's shadow
 * roots, its plain CSS and its workerless pdf.js:
 *
 * - **every page in one scroller**, drawn as it comes near (see `PdfPage`) rather than a page at a
 *   time behind a Next button;
 * - **zoom** with Ctrl+wheel and trackpad pinch as well as the buttons, plus fit-to-width, which is
 *   also what a document opens at;
 * - **Ctrl+F searches the document**, not the rendered page: every hit is counted, boxed over the
 *   text layer, and walked with Enter, which the browser's own find cannot do because only the pages
 *   that have been drawn are in the DOM at all;
 * - the pages carry a **text layer**, so selecting and copying still work.
 *
 * `preview` is the compact form used by `embed` and by the export projection: page one only, fit to
 * whatever width the host gives it, no toolbar, no text layer, nothing to interact with.
 */
const props = withDefaults(defineProps<{ bytes: ArrayBuffer; preview?: boolean }>(), { preview: false });

const emit = defineEmits<{ ready: []; failed: [message: string] }>();

const frame = useTemplateRef<HTMLElement>("frame");
/**
 * The box the pages scroll in — reka's viewport, not an element written here.
 *
 * This is the scroller in every sense the rest of this file means: the `IntersectionObserver` root
 * that decides which pages are near enough to draw, the box a search hit is scrolled into, and the
 * width a page is fitted to. It has to be the element that actually scrolls or virtualisation stops
 * working — an observer rooted on a box that does not scroll never fires.
 *
 * pdf.js is also the reason `base.css` still carries a native scrollbar rule. Not for this scroller,
 * which is the component now, but for the text layer and everything else pdf.js draws for itself.
 */
const scroller = computed(
    () => frame.value?.querySelector<HTMLElement>(".note-file-pdf-frame > [data-slot=scroll-area-viewport]") ?? null
);
/**
 * The find box is `@note/ui`'s `Input`, so the ref is the component and the element is its `$el` —
 * the same shape the shell's own inline rename uses for the same reason.
 */
const searchInput = useTemplateRef<ComponentPublicInstance>("searchInput");
const searchField = (): HTMLInputElement | undefined => searchInput.value?.$el as HTMLInputElement | undefined;

const doc = shallowRef<PDFDocumentProxy>();
const pageCount = ref(0);
const currentPage = ref(1);
const scale = ref(1);
const failure = ref<string>();
const loading = ref(true);

/** Page one's size at scale 1: what fit-to-width divides into, and what sizes an undrawn page. */
const estimate = ref({ width: 612, height: 792 });

const MIN_SCALE = 0.25;
const MAX_SCALE = 6;

function setScale(value: number): void {
    scale.value = Math.min(Math.max(value, MIN_SCALE), MAX_SCALE);
}

// --- opening ------------------------------------------------------------------------------------

let generation = 0;
/** Listeners that need options, undone together when the reader goes away. */
const cleanups: (() => void)[] = [];

async function open(bytes: ArrayBuffer): Promise<void> {
    const mine = ++generation;
    loading.value = true;
    failure.value = undefined;
    closeSearch();
    pageTexts.value = undefined;
    await destroy();
    try {
        const opened = await openPdf(bytes);
        if (mine !== generation) {
            void opened.loadingTask.destroy();
            return;
        }
        doc.value = opened;
        pageCount.value = opened.numPages;
        const first = await opened.getPage(1);
        const viewport = first.getViewport({ scale: 1 });
        estimate.value = { width: viewport.width, height: viewport.height };
        first.cleanup();
        loading.value = false;
        // After the scroller exists: its width is what a page is fitted to.
        await nextTick();
        fitWidth(1.5);
    } catch (error) {
        if (mine !== generation) {
            return;
        }
        loading.value = false;
        failure.value = error instanceof Error ? error.message : "This PDF could not be rendered.";
        emit("failed", failure.value);
    }
}

async function destroy(): Promise<void> {
    const opened = doc.value;
    doc.value = undefined;
    pageCount.value = 0;
    // The loading task, not the document: destroying it releases the transport and the parser's
    // caches, which is where a closed PDF's memory actually is.
    await opened?.loadingTask.destroy().catch(() => undefined);
}

onMounted(() => void open(props.bytes));
watch(
    () => props.bytes,
    (bytes) => void open(bytes)
);
onBeforeUnmount(() => {
    generation += 1;
    observer?.disconnect();
    for (const undo of cleanups) {
        undo();
    }
    void destroy();
});

/** The export projection waits for this rather than for a timeout; the first page settles it. */
function onPainted(pageNumber: number): void {
    if (pageNumber === 1) {
        emit("ready");
    }
}

// --- zoom ---------------------------------------------------------------------------------------

/**
 * Fit to width, which is also what a document opens at.
 *
 * Capped at 1.5 for the opening fit only in spirit — a wide pane and a small page would otherwise
 * open at 300% — but the button itself fits properly, because somebody who presses "fit width" has
 * asked for exactly that.
 */
function fitWidth(cap = Number.POSITIVE_INFINITY): void {
    const available = (scroller.value ?? frame.value)?.clientWidth ?? 0;
    if (available > 0 && estimate.value.width > 0) {
        // The gutter is the page's own margin plus a little air, so a fitted page is not touching
        // the scrollbar.
        setScale(Math.min((available - 32) / estimate.value.width, cap));
    }
}

function zoom(factor: number): void {
    setScale(scale.value * factor);
}

/**
 * Ctrl+wheel, and trackpad pinch — which browsers deliver as a wheel event with `ctrlKey` set, so
 * one handler covers both. `preventDefault` needs a non-passive listener, which is why this is bound
 * in script rather than with `@wheel`.
 *
 * The scale is committed once per frame: a pinch can deliver several events inside one frame, and
 * each committed change reflows the whole column.
 */
let pendingScale = 0;
let wheelFrame = 0;

function onWheel(event: WheelEvent): void {
    if (!event.ctrlKey && !event.metaKey) {
        return;
    }
    event.preventDefault();
    /*
     * A trackpad pinch arrives as a stream of small deltas and a mouse wheel as one notch of about a
     * hundred and twenty, in whatever unit `deltaMode` says — so the raw number cannot be fed to an
     * exponent directly. Left as it was, one notch of a real mouse wheel multiplied the scale by
     * three and four notches hit the ceiling.
     *
     * Normalised to pixels and capped at a notch, a wheel click is about an eighth more or less —
     * roughly what a browser's own zoom does per notch — and a pinch stays smooth.
     */
    const perUnit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
    const step = Math.max(-120, Math.min(120, event.deltaY * perUnit));
    pendingScale = (pendingScale || scale.value) * Math.exp(-step * 0.001);
    if (wheelFrame) {
        return;
    }
    wheelFrame = requestAnimationFrame(() => {
        wheelFrame = 0;
        setScale(pendingScale);
        pendingScale = 0;
    });
}

// --- where we are, and getting somewhere else ---------------------------------------------------

function pageEl(n: number): HTMLElement | null {
    return scroller.value?.querySelector<HTMLElement>(`[data-page="${n}"]`) ?? null;
}

function goToPage(n: number, block: "start" | "nearest" = "start"): void {
    const clamped = Math.min(Math.max(1, Math.round(n) || 1), pageCount.value || 1);
    currentPage.value = clamped;
    pageEl(clamped)?.scrollIntoView({ block, behavior: "auto" });
}

/**
 * Which page is being read: the last one whose top is above two fifths of the way down. Cheap, and
 * it agrees with what a person would say when two pages are on screen at once.
 */
let ticking = false;

function onScroll(): void {
    if (ticking || !scroller.value) {
        return;
    }
    ticking = true;
    requestAnimationFrame(() => {
        ticking = false;
        const root = scroller.value;
        if (!root) {
            return;
        }
        const mark = root.getBoundingClientRect().top + root.clientHeight * 0.4;
        let best = 1;
        for (let n = 1; n <= pageCount.value; n += 1) {
            const element = pageEl(n);
            if (!element) {
                continue;
            }
            if (element.getBoundingClientRect().top <= mark) {
                best = n;
            } else {
                break;
            }
        }
        currentPage.value = best;
    });
}

// --- search -------------------------------------------------------------------------------------

const searchOpen = ref(false);
const query = ref("");
const draft = ref("");
const activeIndex = ref(0);
/** Every page's text, extracted on demand. `undefined` until somebody searches. */
const pageTexts = shallowRef<string[]>();
const extracting = ref(false);

let debounce: ReturnType<typeof setTimeout> | undefined;
watch(draft, (value) => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
        query.value = value;
    }, 150);
});

/**
 * The document's text, page by page, read when the first search is asked for rather than on open.
 *
 * pdf.js runs on this thread (see `pdf.ts`), so extracting a long document is a stutter — and one
 * nobody asked for if they only wanted to read it. Awaiting each page yields between them, which
 * keeps the stutter to a page at a time.
 */
async function extract(): Promise<void> {
    const opened = doc.value;
    if (!opened || pageTexts.value || extracting.value) {
        return;
    }
    const mine = generation;
    extracting.value = true;
    const texts: string[] = new Array<string>(opened.numPages).fill("");
    try {
        for (let n = 1; n <= opened.numPages; n += 1) {
            if (mine !== generation) {
                return;
            }
            const page = await opened.getPage(n);
            const content = await page.getTextContent();
            texts[n - 1] = joinTextItems(content.items.flatMap((item) => ("str" in item ? [item.str] : []))).text;
        }
        if (mine === generation) {
            pageTexts.value = texts;
        }
    } finally {
        extracting.value = false;
    }
}

/** Every hit in the document, in reading order: which page, and which hit on that page. */
const matches = computed<{ page: number; local: number }[]>(() => {
    const texts = pageTexts.value;
    const needle = query.value.trim();
    if (!texts || !needle) {
        return [];
    }
    const out: { page: number; local: number }[] = [];
    for (let index = 0; index < texts.length; index += 1) {
        const count = findMatches(texts[index], needle).length;
        for (let local = 0; local < count; local += 1) {
            out.push({ page: index + 1, local });
        }
    }
    return out;
});

const activeMatch = computed(() => matches.value[activeIndex.value]);
/** True once the text is in and none of it matched — as opposed to "still reading the document". */
const searchedNothing = computed(
    () => query.value.trim().length > 0 && pageTexts.value !== undefined && matches.value.length === 0
);
const hasText = computed(() => pageTexts.value?.some((text) => text.trim().length > 0) ?? true);

watch(matches, () => {
    activeIndex.value = 0;
});

watch(activeMatch, (match) => {
    if (match) {
        // Make the page exist so it can draw and centre the hit itself.
        goToPage(match.page, "nearest");
    }
});

function step(delta: number): void {
    const count = matches.value.length;
    if (count > 0) {
        activeIndex.value = (activeIndex.value + delta + count) % count;
    }
}

function openSearch(): void {
    searchOpen.value = true;
    void extract();
    requestAnimationFrame(() => {
        searchField()?.focus();
        searchField()?.select();
    });
}

function closeSearch(): void {
    searchOpen.value = false;
    draft.value = "";
    query.value = "";
}

/** Which page's hits are this one's, for the page that owns the current hit. */
function activeLocalOn(pageNumber: number): number {
    const match = activeMatch.value;
    return match && match.page === pageNumber ? match.local : -1;
}

// --- the keyboard -------------------------------------------------------------------------------

function onScreen(element: HTMLElement | undefined): boolean {
    return element !== undefined && element.getClientRects().length > 0;
}

/** The focused element, followed down through every shadow root that has one of its own. */
function deepestActive(): Element | null {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) {
        active = active.shadowRoot.activeElement;
    }
    return active;
}

/** …and back up again, crossing shadow boundaries, to see whether it is inside this reader. */
function holdsFocus(element: HTMLElement): boolean {
    let node: Node | null = deepestActive();
    while (node) {
        if (node === element) {
            return true;
        }
        node = node instanceof ShadowRoot ? node.host : node.parentNode;
    }
    return false;
}

/**
 * Whether Ctrl+F is for this reader.
 *
 * The shell mounts several plugin instances at once — two panes, a tab that has scrolled out of the
 * live window — and a keystroke arrives at all of them. The one the user has clicked in wins; if
 * nobody has clicked, the only one on screen takes it; and if two are on screen the key is left to
 * the browser, because guessing would take find-in-page away from whichever was meant.
 */
function addressed(): boolean {
    const own = frame.value;
    if (props.preview || !onScreen(own ?? undefined) || !own) {
        return false;
    }
    if (holdsFocus(own)) {
        return true;
    }
    const visible = [...readers].map((get) => get()).filter(onScreen);
    return visible.length === 1;
}

function onKeydown(event: KeyboardEvent): void {
    if (event.key === "f" && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
        if (!doc.value || !addressed()) {
            return;
        }
        event.preventDefault();
        openSearch();
    }
}

function onSearchKeydown(event: KeyboardEvent): void {
    if (event.key === "Enter") {
        event.preventDefault();
        step(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
        event.preventDefault();
        closeSearch();
    }
}

// --- wiring the listeners that need options -----------------------------------------------------

let observer: ResizeObserver | undefined;

onMounted(() => {
    const reader = (): HTMLElement | undefined => frame.value ?? undefined;
    readers.add(reader);
    cleanups.push(() => readers.delete(reader));

    if (!props.preview) {
        window.addEventListener("keydown", onKeydown);
        cleanups.push(() => window.removeEventListener("keydown", onKeydown));
    }

    // Non-passive, or `preventDefault` on a wheel does nothing and the browser zooms the whole shell.
    const host = frame.value;
    if (host && !props.preview) {
        host.addEventListener("wheel", onWheel, { passive: false });
        cleanups.push(() => host.removeEventListener("wheel", onWheel));
    }

    // A preview is sized by its host, so it refits when the host changes width — and only when the
    // change is worth a redraw, since a pane being dragged emits one per frame.
    if (props.preview && typeof ResizeObserver !== "undefined" && frame.value) {
        let last = frame.value.clientWidth;
        observer = new ResizeObserver((entries) => {
            const width = entries[0]?.contentRect.width ?? 0;
            if (width > 0 && Math.abs(width - last) / Math.max(last, 1) > 0.1) {
                last = width;
                fitWidth();
            }
        });
        observer.observe(frame.value);
    }
});

const zoomPercent = computed(() => Math.round(scale.value * 100));
</script>

<template>
    <div
        ref="frame"
        class="note-file-pdf flex min-h-0 flex-1 flex-col gap-2"
        :data-preview="preview"
        data-testid="file-pdf"
    >
        <!--
            The toolbar is the shell's own controls, not a skin over native ones: `@note/ui`'s
            `Button` and `Input`, the same components every other pane is built from. A strip of
            hand-styled `<button>`s tracked the theme by accident — it had its own border, its own
            hover and its own idea of a focus ring — and the one place a person meets this plugin
            beside a document is exactly where that shows.
        -->
        <div v-if="!preview" class="flex flex-wrap items-center gap-1">
            <Button
                variant="ghost"
                size="icon-sm"
                :disabled="currentPage <= 1"
                title="Previous page"
                aria-label="Previous page"
                data-testid="file-pdf-previous"
                @click="goToPage(currentPage - 1)"
            >
                <ChevronUp />
            </Button>
            <Input
                class="h-8 w-14 px-1 text-center text-[0.8125rem] tabular-nums"
                type="text"
                inputmode="numeric"
                aria-label="Page"
                :model-value="currentPage"
                data-testid="file-pdf-page-input"
                @change="goToPage(Number(($event.target as HTMLInputElement).value))"
                @keydown.enter="goToPage(Number(($event.target as HTMLInputElement).value))"
            />
            <span class="text-[0.8125rem] whitespace-nowrap text-muted-foreground tabular-nums"
                >of {{ pageCount || "…" }}</span
            >
            <Button
                variant="ghost"
                size="icon-sm"
                :disabled="currentPage >= pageCount"
                title="Next page"
                aria-label="Next page"
                data-testid="file-pdf-next"
                @click="goToPage(currentPage + 1)"
            >
                <ChevronDown />
            </Button>

            <span class="flex-1" />

            <Button
                variant="ghost"
                size="icon-sm"
                title="Zoom out"
                aria-label="Zoom out"
                data-testid="file-pdf-zoom-out"
                @click="zoom(1 / 1.2)"
            >
                <ZoomOut />
            </Button>
            <span class="w-11 text-center text-[0.8125rem] whitespace-nowrap text-muted-foreground tabular-nums"
                >{{ zoomPercent }}%</span
            >
            <Button
                variant="ghost"
                size="icon-sm"
                title="Zoom in"
                aria-label="Zoom in"
                data-testid="file-pdf-zoom-in"
                @click="zoom(1.2)"
            >
                <ZoomIn />
            </Button>
            <Button
                variant="ghost"
                size="sm"
                title="Fit to width"
                data-testid="file-pdf-fit"
                class="text-[0.8125rem]"
                @click="fitWidth()"
            >
                <Maximize2 class="rotate-45" />
                Fit
            </Button>
            <Button
                :variant="searchOpen ? 'secondary' : 'ghost'"
                size="sm"
                title="Find in this document (Ctrl+F)"
                :data-open="searchOpen"
                data-testid="file-pdf-search-toggle"
                class="text-[0.8125rem]"
                @click="searchOpen ? closeSearch() : openSearch()"
            >
                <Search />
                Find
            </Button>
        </div>

        <div v-if="searchOpen && !preview" class="flex items-center gap-1" data-testid="file-pdf-search">
            <div class="relative min-w-24 flex-1">
                <Search class="absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                    ref="searchInput"
                    v-model="draft"
                    class="h-8 pr-2 pl-7 text-[0.8125rem]"
                    type="text"
                    placeholder="Find in this document"
                    aria-label="Find in this document"
                    data-testid="file-pdf-search-input"
                    @keydown="onSearchKeydown"
                />
            </div>
            <span
                class="text-[0.8125rem] whitespace-nowrap text-muted-foreground tabular-nums"
                data-testid="file-pdf-search-count"
            >
                <template v-if="extracting && !pageTexts">reading…</template>
                <template v-else-if="matches.length">{{ activeIndex + 1 }} / {{ matches.length }}</template>
                <template v-else-if="searchedNothing">no matches</template>
            </span>
            <Button
                variant="ghost"
                size="icon-sm"
                :disabled="!matches.length"
                title="Previous match"
                aria-label="Previous match"
                @click="step(-1)"
            >
                <ArrowUp />
            </Button>
            <Button
                variant="ghost"
                size="icon-sm"
                :disabled="!matches.length"
                title="Next match"
                aria-label="Next match"
                @click="step(1)"
            >
                <ArrowDown />
            </Button>
            <Button variant="ghost" size="icon-sm" title="Close" aria-label="Close the find bar" @click="closeSearch">
                <X />
            </Button>
        </div>
        <!-- A scan with no text in it: say so, rather than let "no matches" read as "not here". -->
        <p v-if="searchOpen && pageTexts && !hasText" class="text-[0.8125rem] text-muted-foreground">
            This PDF is a scan with no text in it, so there is nothing to search.
        </p>

        <p v-if="failure" class="text-[0.875rem] text-muted-foreground" data-testid="file-pdf-error">{{ failure }}</p>

        <!-- Both axes: a page zoomed past the pane's width is why the horizontal bar is here, and
             `w-max min-w-full` on the column below is what makes it appear only then. -->
        <ScrollArea v-else class="note-file-pdf-frame min-h-0 flex-1" @scroll.capture="onScroll">
            <p v-if="loading" class="text-[0.875rem] text-muted-foreground">Loading…</p>
            <div v-else-if="doc" class="note-file-pdf-pages flex w-max min-w-full flex-col items-center gap-3 pb-3">
                <PdfPage
                    v-for="n in preview ? 1 : pageCount"
                    :key="n"
                    :doc="doc"
                    :page-number="n"
                    :scale="scale"
                    :estimate="estimate"
                    :query="query"
                    :active-local="activeLocalOn(n)"
                    :root="scroller"
                    :eager="preview"
                    :text="!preview"
                    @painted="onPainted(n)"
                />
            </div>
            <ScrollBar orientation="horizontal" />
        </ScrollArea>
    </div>
</template>
