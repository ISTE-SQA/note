<script setup lang="ts">
import PdfPage from "./PdfPage.vue";
import type { ContainerContext } from "@note/plugin-api";
import { ScrollArea, ScrollBar } from "@note/ui/scroll-area";
import { openPdf, type PDFDocumentProxy } from "../lib/pdf";
import { findMatches, joinTextItems } from "../lib/pdf-search";
import { registerReader, type PdfMatch } from "../lib/readers";
import { snippetAround } from "@note/ui/lib/snippet";
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { ChevronDown, ChevronUp, Maximize2, ZoomIn, ZoomOut } from "@lucide/vue";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";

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
 * - **zoom** with Ctrl+wheel, a trackpad pinch and a two-finger pinch on a touch screen as well as the
 *   buttons, plus fit-to-width, which is also what a document opens at;
 * - **the shell's find panel searches the document**, not the rendered page: this component extracts
 *   every page's text, counts the hits and boxes the current one over the text layer, which the
 *   browser's own find cannot do because only the pages that have been drawn are in the DOM at all.
 *   The box, the input and the keyboard belong to the shell now (ADR 0059); what is left here is the
 *   part only a reader can do, reached through `lib/readers.ts`;
 * - the pages carry a **text layer**, so selecting and copying still work.
 *
 * `preview` is the compact form used by `embed` and by the export projection: page one only, fit to
 * whatever width the host gives it, no toolbar, no text layer, nothing to interact with.
 */
const props = withDefaults(
    defineProps<{
        bytes: ArrayBuffer;
        preview?: boolean;
        /**
         * The container context this reader belongs to, when it has one.
         *
         * Absent for the export projection, which renders a page with nothing to search from. Present
         * everywhere else, and it is the key the container type finds this reader by (ADR 0059).
         */
        ctx?: ContainerContext;
    }>(),
    { preview: false, ctx: undefined }
);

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
/**
 * The open in progress, for a search that arrives before it is done.
 *
 * The reader is registered the moment this component exists (`registerReader`, below), which is a
 * fetch and a chunk before pdf.js has parsed anything: `Ctrl+F` pressed in that gap found no document
 * to read and answered "nothing matches" about a file that had not been looked at. `extract` waits for
 * this first, so the answer is about the document rather than about the moment.
 */
let opening: Promise<void> = Promise.resolve();
/** Listeners that need options, undone together when the reader goes away. */
const cleanups: (() => void)[] = [];

async function open(bytes: ArrayBuffer): Promise<void> {
    const mine = ++generation;
    loading.value = true;
    failure.value = undefined;
    resetSearch();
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

onMounted(() => {
    opening = open(props.bytes);
});
watch(
    () => props.bytes,
    (bytes) => {
        opening = open(bytes);
    }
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

/**
 * **A two-finger pinch on a touch screen.**
 *
 * The shell turns the page's own pinch-zoom off — a pinch that scales the whole application is never
 * what a person on a phone wants — and a touch pinch is not a wheel event the way a trackpad's is, so
 * on Android a PDF could not be zoomed by hand at all (reported 2026-10-06); only the buttons did it.
 *
 * During the gesture the column of pages is **transformed, not re-laid out**: every committed scale
 * redraws each visible page's canvas, and doing that sixty times a second under a finger is a stutter
 * where the browser's own pinch is smooth. The transform keeps the point between the fingers under the
 * fingers, and moving both fingers pans, as every pinch on the phone does. When a finger lifts the
 * scale is committed once, and the scroller is moved so that the same point of the document is still
 * where the fingers were — the one place the person was looking.
 *
 * One finger is left to the scroller. Within the zoom range the buttons use, so a pinch cannot reach a
 * scale the toolbar could not get back from.
 */
let pinch:
    | {
          distance: number;
          scale: number;
          /** The point between the fingers when the pinch began, in the column's own coordinates. */
          at: { x: number; y: number };
          start: { x: number; y: number };
          now: { x: number; y: number };
          factor: number;
      }
    | undefined;

function pagesColumn(): HTMLElement | null {
    return frame.value?.querySelector<HTMLElement>(".note-file-pdf-pages") ?? null;
}

function fingers(event: TouchEvent): { x: number; y: number; distance: number } | undefined {
    const [a, b] = [event.touches[0], event.touches[1]];
    if (!a || !b || event.touches.length !== 2) {
        return undefined;
    }
    return {
        x: (a.clientX + b.clientX) / 2,
        y: (a.clientY + b.clientY) / 2,
        distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)
    };
}

function onTouchStart(event: TouchEvent): void {
    const pair = fingers(event);
    const column = pagesColumn();
    if (!pair || !column || pair.distance < 1) {
        return;
    }
    // The second finger: from here the gesture is the pinch's, and not the scroller's.
    if (event.cancelable) {
        event.preventDefault();
    }
    const box = column.getBoundingClientRect();
    pinch = {
        distance: pair.distance,
        scale: scale.value,
        at: { x: pair.x - box.left, y: pair.y - box.top },
        start: { x: pair.x, y: pair.y },
        now: { x: pair.x, y: pair.y },
        factor: 1
    };
    column.style.transformOrigin = `${pinch.at.x}px ${pinch.at.y}px`;
    column.style.willChange = "transform";
}

function onTouchMove(event: TouchEvent): void {
    const pair = fingers(event);
    const column = pagesColumn();
    if (!pinch || !pair || !column) {
        return;
    }
    if (event.cancelable) {
        event.preventDefault();
    }
    const wanted = pinch.scale * (pair.distance / pinch.distance);
    const clamped = Math.min(Math.max(wanted, MIN_SCALE), MAX_SCALE);
    pinch.factor = clamped / pinch.scale;
    pinch.now = { x: pair.x, y: pair.y };
    const dx = pinch.now.x - pinch.start.x;
    const dy = pinch.now.y - pinch.start.y;
    column.style.transform = `translate(${dx}px, ${dy}px) scale(${pinch.factor})`;
}

async function onTouchEnd(event: TouchEvent): Promise<void> {
    if (!pinch || event.touches.length >= 2) {
        return;
    }
    const ended = pinch;
    pinch = undefined;
    const column = pagesColumn();
    if (column) {
        column.style.transform = "";
        column.style.transformOrigin = "";
        column.style.willChange = "";
    }
    setScale(ended.scale * ended.factor);
    await nextTick();
    const view = scroller.value;
    const after = pagesColumn()?.getBoundingClientRect();
    if (!view || !after) {
        return;
    }
    // Where the point that was under the fingers is now, against where the fingers are.
    const factor = scale.value / ended.scale;
    view.scrollLeft += after.left + ended.at.x * factor - ended.now.x;
    view.scrollTop += after.top + ended.at.y * factor - ended.now.y;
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

// --- search ------------------------------------------------------------------------------------
//
// The input, the result list and the keyboard are the shell's (ADR 0059). What is left here is the
// half only a reader can do: extracting the text pdf.js has not drawn yet, counting the hits, and
// putting the box on the current one. `lib/readers.ts` is how the container type reaches it.

const query = ref("");
const activeIndex = ref(0);
/** Every page's text, extracted on demand. `undefined` until somebody searches. */
const pageTexts = shallowRef<string[]>();
/**
 * In-flight extraction, so two searches in a row do not read the document twice — and so that the
 * shell's panel, which awaits `find`, is the one thing saying "searching" rather than a second
 * spinner here saying "reading".
 */
let extraction: Promise<void> | undefined;

/**
 * The document's text, page by page, read when the first search is asked for rather than on open.
 *
 * pdf.js runs on this thread (see `pdf.ts`), so extracting a long document is a stutter — and one
 * nobody asked for if they only wanted to read it. Awaiting each page yields between them, which
 * keeps the stutter to a page at a time.
 */
async function extract(): Promise<void> {
    await opening;
    const opened = doc.value;
    if (!opened || pageTexts.value) {
        return;
    }
    extraction ??= (async () => {
        const mine = generation;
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
            extraction = undefined;
        }
    })();
    return extraction;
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
/** False once the text is in and there is none of it — a scan. `undefined` while that is unknown. */
const hasText = computed(() =>
    pageTexts.value === undefined ? undefined : pageTexts.value.some((text) => text.trim().length > 0)
);

watch(activeMatch, (match) => {
    if (match) {
        // Make the page exist so it can draw and centre the hit itself.
        goToPage(match.page, "nearest");
    }
});

/** Which page's hits are this one's, for the page that owns the current hit. */
function activeLocalOn(pageNumber: number): number {
    const match = activeMatch.value;
    return match && match.page === pageNumber ? match.local : -1;
}

/** Forgets what was searched — the document underneath has been replaced. */
function resetSearch(): void {
    query.value = "";
    activeIndex.value = 0;
    pageTexts.value = undefined;
    extraction = undefined;
}

/**
 * The reader, as the container type sees it (`lib/readers.ts`).
 *
 * Registered only when there is a context and this is not a preview: a preview draws page one at the
 * width its host gave it, with no scroller and no text layer, so there is nothing here it could show
 * anybody.
 */
if (props.ctx && !props.preview) {
    const ctx = props.ctx;
    cleanups.push(
        registerReader(ctx, {
            async find(term, signal): Promise<PdfMatch[]> {
                query.value = term;
                await extract();
                if (signal.aborted) {
                    return [];
                }
                const texts = pageTexts.value;
                const needle = term.trim();
                if (!texts || !needle) {
                    return [];
                }
                const out: PdfMatch[] = [];
                for (let index = 0; index < texts.length; index += 1) {
                    const text = texts[index];
                    findMatches(text, needle).forEach((match, local) => {
                        out.push({ page: index + 1, local, snippet: snippetAround(text, match.start, match.end) });
                    });
                }
                return out;
            },
            reveal(page, local): boolean {
                const at = matches.value.findIndex((match) => match.page === page && match.local === local);
                if (at === -1) {
                    return false;
                }
                // The watcher on `activeMatch` scrolls the page in; `activeLocalOn` boxes the hit.
                activeIndex.value = at;
                return true;
            },
            hasText: () => hasText.value
        })
    );
}

// --- wiring the listeners that need options -----------------------------------------------------

let observer: ResizeObserver | undefined;

onMounted(() => {
    // Non-passive, or `preventDefault` on a wheel does nothing and the browser zooms the whole shell.
    const host = frame.value;
    if (host && !props.preview) {
        host.addEventListener("wheel", onWheel, { passive: false });
        cleanups.push(() => host.removeEventListener("wheel", onWheel));
        // Non-passive for the same reason: the pinch's `preventDefault` is what keeps the scroller
        // from panning under the fingers while the pages are being scaled.
        const end = (event: TouchEvent): void => void onTouchEnd(event);
        host.addEventListener("touchstart", onTouchStart, { passive: false });
        host.addEventListener("touchmove", onTouchMove, { passive: false });
        host.addEventListener("touchend", end);
        host.addEventListener("touchcancel", end);
        cleanups.push(() => {
            host.removeEventListener("touchstart", onTouchStart);
            host.removeEventListener("touchmove", onTouchMove);
            host.removeEventListener("touchend", end);
            host.removeEventListener("touchcancel", end);
        });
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

            The `p-[3px]` is the focus ring's, not the layout's. Every control in this row draws its
            ring as a 3px *outset* box-shadow, and the row is the first child of `FileView`'s viewer
            box, which is `overflow-auto` — so with the row flush against that edge the top 3px of the
            ring of whichever control has focus was cut off flat, and the leftmost and rightmost
            controls lost their side of it too. The scroller cannot clip what it has padding for.
        -->
        <div v-if="!preview" class="flex flex-wrap items-center gap-1 p-[3px]">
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
        </div>

        <!--
            The find bar that used to be here is the shell's panel now (ADR 0059). It is not a
            smaller version of what was here: it lists the matches with the words around each, which
            a "3 / 17" stepper cannot do, and it is the same panel in every container.
        -->
        <p v-if="failure" class="text-[0.875rem] text-muted-foreground" data-testid="file-pdf-error">{{ failure }}</p>

        <!-- Both axes: a page zoomed past the pane's width is why the horizontal bar is here, and
             `w-max min-w-full` on the column below is what makes it appear only then. -->
        <ScrollArea v-else class="note-file-pdf-frame min-h-0 flex-1" @scroll.capture="onScroll">
            <p v-if="loading" class="text-[0.875rem] text-muted-foreground select-none">Loading…</p>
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
