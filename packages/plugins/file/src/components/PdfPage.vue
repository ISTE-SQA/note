<script setup lang="ts">
import { TextLayer, type PDFDocumentProxy, type PDFPageProxy, type PageViewport, type RenderTask } from "../lib/pdf";
import { findMatches, joinTextItems, matchItemRanges } from "../lib/pdf-search";
import { revealIn } from "@note/ui/lib/reveal";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";

/**
 * One page of a PDF: a canvas, the text over it, and the search hits over that.
 *
 * Ported from the volz-tool's reader, whose three ideas are what make a long document usable and are
 * all worth keeping:
 *
 * 1. **A page renders when it comes near the viewport**, not when the document opens. Note runs
 *    pdf.js on the main thread (see `pdf.ts`), so rasterising three hundred pages up front is not a
 *    slow start, it is a frozen tab.
 * 2. **Zoom does not wait for the raster.** The outer box is sized by arithmetic at the target scale
 *    immediately, and the bitmap already on screen is CSS-scaled to fill it until a fresh raster
 *    lands. Pages reflow at once and sharpen a moment later, rather than the whole column freezing
 *    per wheel tick.
 * 3. **The new bitmap is painted in one step.** Rendering into a detached canvas and blitting keeps
 *    the visible page from blanking between zoom levels, which is what resizing a live canvas does.
 */
const props = withDefaults(
    defineProps<{
        doc: PDFDocumentProxy;
        pageNumber: number;
        scale: number;
        /**
         * The size of page one at scale 1, in PDF points, used until this page's own is known.
         *
         * A page is only *resolved* when it comes near, so a three-hundred-page document opens
         * without parsing three hundred page dictionaries — and a column of boxes has to be some
         * size before that happens or the scrollbar is a lie. Nearly every document is uniform, so
         * page one is a good guess and the wrong ones correct themselves on approach.
         */
        estimate: { width: number; height: number };
        /** The current search, if any. Every occurrence on this page is boxed. */
        query?: string;
        /** Which of this page's hits is the current one, or -1 for none. */
        activeLocal?: number;
        /** The scroller this page lives in, used as the observer's root. */
        root?: HTMLElement | null;
        /** Renders on mount instead of on approach — the export projection has no scroller. */
        eager?: boolean;
        /** Lays the page's text over the canvas, so it can be selected and searched. */
        text?: boolean;
    }>(),
    { query: "", activeLocal: -1, root: null, eager: false, text: true }
);

const emit = defineEmits<{ painted: [] }>();

const page = shallowRef<PDFPageProxy>();
const rootEl = ref<HTMLElement>();
const canvasEl = ref<HTMLCanvasElement>();
const textEl = ref<HTMLElement>();
const highlightEl = ref<HTMLElement>();

const near = ref(false);
const painted = ref(false);

/**
 * The scale the bitmap on screen was actually drawn at, and the geometry that goes with it. Zero
 * until something has been drawn. `props.scale` is where the user is zooming *to*; these two diverge
 * during a gesture and meet again when it settles.
 */
const rasterScale = ref(0);
const rasterViewport = shallowRef<PageViewport>();

/** The page's size at the target scale — arithmetic, no rasterising, so it is free every frame. */
const boxViewport = computed(() => {
    const known = page.value?.getViewport({ scale: 1 }) ?? props.estimate;
    return { width: known.width * props.scale, height: known.height * props.scale };
});

/** How much to stretch the current bitmap to stand in for one at the target scale. 1 once settled. */
const bridge = computed(() => (rasterScale.value ? props.scale / rasterScale.value : 1));

let items: { text: string; starts: number[]; divs: HTMLElement[] } | undefined;
let task: RenderTask | undefined;
let layer: TextLayer | undefined;
let observer: IntersectionObserver | undefined;

/**
 * Rasters are throttled rather than debounced. A wheel zoom delivers dozens of scale changes a
 * second; re-rastering on every one of them is hopeless on the main thread, and re-rastering only
 * when the gesture *stops* leaves the page visibly soft the whole way. Every 150ms the page catches
 * up with wherever the zoom has got to, and the trailing tick always lands on the resting scale.
 */
const RASTER_INTERVAL = 150;
let timer: ReturnType<typeof setTimeout> | undefined;
let lastRasterAt = 0;

function schedule(immediate = false): void {
    if ((!near.value && !props.eager) || !page.value) {
        return;
    }
    if (immediate || rasterScale.value === 0) {
        clearTimeout(timer);
        timer = undefined;
        lastRasterAt = Date.now();
        void raster();
        return;
    }
    if (timer !== undefined) {
        return;
    }
    timer = setTimeout(
        () => {
            timer = undefined;
            lastRasterAt = Date.now();
            void raster();
        },
        Math.max(0, RASTER_INTERVAL - (Date.now() - lastRasterAt))
    );
}

async function raster(): Promise<void> {
    const canvas = canvasEl.value;
    const resolved = page.value;
    if (!canvas || !resolved) {
        return;
    }
    const at = props.scale;
    const viewport = resolved.getViewport({ scale: at });
    // Two device pixels per CSS pixel is where sharpness stops being visible and cost does not; a
    // three-times display would otherwise rasterise nine times the area of a 1× one, on this thread.
    const ratio = Math.min(globalThis.devicePixelRatio || 1, 2);
    const width = Math.floor(viewport.width * ratio);
    const height = Math.floor(viewport.height * ratio);

    cancel();

    const buffer = document.createElement("canvas");
    buffer.width = width;
    buffer.height = height;
    const current = resolved.render({
        canvas: buffer,
        viewport,
        transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0]
    });
    task = current;
    try {
        await current.promise;
    } catch (error) {
        // A newer raster owns the page now, which is ordinary. Anything else is a failure to draw
        // and is left to reject: this used to swallow every error, and that is why pdf.js calling a
        // method Electron's Chromium did not have showed up as a column of blank white pages with
        // nothing in the console to say so. See the note at the top of `lib/pdf.ts`.
        if (!cancelled(error)) {
            throw error;
        }
        return;
    }
    if (task !== current) {
        return;
    }

    canvas.width = width;
    canvas.height = height;
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
    canvas.getContext("2d")?.drawImage(buffer, 0, 0);

    rasterViewport.value = viewport;
    rasterScale.value = at;

    if (props.text) {
        await layText(resolved, viewport, at);
    }
    if (!painted.value) {
        painted.value = true;
        emit("painted");
    }
    paint();
}

/** The invisible text pdf.js positions over the glyphs: selection, and the geometry search needs. */
async function layText(resolved: PDFPageProxy, viewport: PageViewport, at: number): Promise<void> {
    const container = textEl.value;
    if (!container) {
        return;
    }
    container.replaceChildren();
    container.style.width = `${Math.floor(viewport.width)}px`;
    container.style.height = `${Math.floor(viewport.height)}px`;
    // pdf.js sizes its spans from this variable rather than from the container's box, so the two have
    // to be told the same scale or the text drifts off the glyphs it is covering.
    container.style.setProperty("--total-scale-factor", String(at));
    const current = new TextLayer({
        textContentSource: resolved.streamTextContent(),
        container,
        viewport
    });
    layer = current;
    await current.render();
    if (layer !== current) {
        return;
    }
    items = { ...joinTextItems(current.textContentItemsStr), divs: current.textDivs };
}

/** pdf.js's own names for "something newer replaced this", which is not a failure to report. */
function cancelled(error: unknown): boolean {
    return error instanceof Error && ["RenderingCancelledException", "AbortException"].includes(error.name);
}

function cancel(): void {
    task?.cancel();
    task = undefined;
    layer?.cancel();
    layer = undefined;
}

/**
 * Draws a box over every occurrence of the search on this page, the current one emphasised.
 *
 * The boxes come from real DOM ranges over the text layer rather than from pdf.js's item geometry,
 * because a match usually spans several items and only the browser knows where the glyphs of half an
 * item actually are.
 */
function paint(): void {
    const layerEl = highlightEl.value;
    const container = rootEl.value;
    if (!layerEl || !container) {
        return;
    }
    layerEl.replaceChildren();
    const found = items;
    const needle = props.query.trim();
    if (!found || !needle) {
        return;
    }

    const base = container.getBoundingClientRect();
    // Client rects come back in screen coordinates, and mid-zoom the wrapper carries the bridge
    // transform — so divide it back out to land in the wrapper's own space, where the boxes live.
    const stretch = bridge.value || 1;

    findMatches(found.text, needle).forEach((match, local) => {
        const active = local === props.activeLocal;
        let first: HTMLElement | undefined;
        for (const part of matchItemRanges(match, found.starts)) {
            const node = found.divs[part.itemIndex]?.firstChild;
            if (!node || node.nodeType !== Node.TEXT_NODE) {
                continue;
            }
            const range = document.createRange();
            const length = node.textContent?.length ?? 0;
            range.setStart(node, Math.min(part.from, length));
            range.setEnd(node, Math.min(part.to, length));
            for (const rect of range.getClientRects()) {
                const box = document.createElement("div");
                box.className = active ? `${HIT} ${HIT_ACTIVE}` : HIT;
                // Marked so the box can be found again after the layer is redrawn. `HIT_ACTIVE` is
                // several utility classes and is not a selector.
                if (active) {
                    box.setAttribute("data-hit-active", "");
                }
                box.style.left = `${(rect.left - base.left) / stretch}px`;
                box.style.top = `${(rect.top - base.top) / stretch}px`;
                box.style.width = `${rect.width / stretch}px`;
                box.style.height = `${rect.height / stretch}px`;
                layerEl.appendChild(box);
                first ??= box;
            }
        }
        if (active && first) {
            /**
             * Only the viewer's own scroller, and held while the pages settle.
             *
             * `scrollIntoView` walked every scroller between this box and the document — out of the
             * shadow root and into the shell's panes — so going to a match moved the page under the
             * tab strip. And a match a hundred pages away is reached across pages that have not been
             * rendered yet: each one that draws changes height, and the single scroll this used to do
             * landed wherever that left it. `revealIn` re-centres until the box stops moving.
             */
            const viewport = first.closest<HTMLElement>("[data-slot=scroll-area-viewport]");
            if (viewport) {
                void revealIn(viewport, () => layerEl.querySelector<HTMLElement>("[data-hit-active]"));
            }
        }
    });
}

function observe(): void {
    observer?.disconnect();
    if (!rootEl.value || props.eager) {
        return;
    }
    observer = new IntersectionObserver(
        (entries) => {
            near.value = entries[0]?.isIntersecting ?? false;
        },
        // A page and a half of slack either way: by the time a page is on screen it has been drawn.
        { root: props.root, rootMargin: "150% 0px" }
    );
    observer.observe(rootEl.value);
}

/** Resolved once, on approach: the proxy is this page's parsed dictionary and it is worth keeping. */
async function resolve(): Promise<void> {
    if (page.value) {
        schedule(true);
        return;
    }
    page.value = await props.doc.getPage(props.pageNumber);
    schedule(true);
}

onMounted(() => {
    observe();
    if (props.eager) {
        void resolve();
    }
});

onBeforeUnmount(() => {
    observer?.disconnect();
    clearTimeout(timer);
    cancel();
    // The page's operator list and image cache are the expensive part of holding it; a viewer walking
    // a three-hundred-page document without this ends up holding all of it.
    page.value?.cleanup();
});

// The scroller is resolved by the parent after its children mount, so this arrives late.
watch(() => props.root, observe);
watch(near, (visible) => void (visible && resolve()));
watch(
    () => props.scale,
    () => schedule()
);
watch([() => props.query, () => props.activeLocal], () => painted.value && paint());
watch(
    () => props.text,
    (wanted) => wanted && painted.value && schedule(true)
);

/**
 * A search hit drawn over the text layer: a translucent wash, and a stronger one on the hit you are on.
 *
 * Utilities in a string rather than two rules in `style.css`, which is where they used to be. Tailwind
 * scans this file whole — `@source "./"` does not care that the class name is assigned in JavaScript
 * rather than written in a template — so the only thing the stylesheet was buying was distance from
 * the code that positions the same element four lines below.
 *
 * The colours stay literal sky blues rather than becoming `--primary`: a highlight over somebody
 * else's rendered page has to be legible against whatever that page is, and the brand token is a
 * near-black that vanishes into body text.
 */
const HIT = "absolute rounded-[2px] bg-sky-400/40";
const HIT_ACTIVE = "bg-sky-500/55 outline-1 outline-sky-600";
</script>

<template>
    <div
        ref="rootEl"
        class="relative overflow-hidden bg-white shadow-[0_1px_3px_rgb(0_0_0/0.18)] [&_canvas]:block"
        :data-page="pageNumber"
        :data-painted="painted"
        :style="{
            width: `${Math.floor(boxViewport.width)}px`,
            height: `${Math.floor(boxViewport.height)}px`,
            // Off-screen pages skip layout and paint entirely, which is what keeps a zoom on a long
            // document from reflowing three hundred boxes a tick. The explicit size above is what
            // keeps the scrollbar honest while they are skipped.
            contentVisibility: 'auto',
            containIntrinsicSize: `${Math.floor(boxViewport.width)}px ${Math.floor(boxViewport.height)}px`
        }"
    >
        <!-- Canvas and text sit at the scale they were drawn at; the wrapper is stretched to the
             scale the user has zoomed to until a fresh raster catches up. -->
        <div
            class="absolute top-0 left-0 origin-top-left"
            :style="{
                width: rasterViewport ? `${Math.floor(rasterViewport.width)}px` : undefined,
                height: rasterViewport ? `${Math.floor(rasterViewport.height)}px` : undefined,
                transform: bridge === 1 ? undefined : `scale(${bridge})`
            }"
        >
            <canvas ref="canvasEl" />
            <div v-if="text" ref="textEl" class="textLayer" />
            <div ref="highlightEl" class="pointer-events-none absolute inset-0" />
        </div>
    </div>
</template>
