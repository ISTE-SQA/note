<script setup lang="ts">
// Before anything imports Excalidraw, statically or dynamically: the editor resolves its font
// sources while its own module body runs, and a bundler is free to order this plugin's code after it.
import "../react/fonts.js";
import { loadFiles } from "../lib/files.js";
import {
    EXPORT_PADDING,
    readBackground,
    readElements,
    sceneBounds,
    TRANSPARENT,
    type StoredElement
} from "../lib/scene.js";
import type { ContainerContext } from "@note/plugin-api";
import { embedInlineSize } from "@note/ui/lib/embed-scale";
import type { ExportSceneData } from "@excalidraw/excalidraw";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { BinaryFiles } from "@excalidraw/excalidraw/types";
import type { LoroDoc } from "loro-crdt";
import { computed, onBeforeUnmount, ref, useTemplateRef, watch } from "vue";

/**
 * A drawing seen from somewhere else: quoted in a document, listed in the sidebar, or on its way into
 * a PDF.
 *
 * It is a **picture, not an editor**, and that is a decision rather than a saving. A canvas is a thing
 * that captures the wheel: an editor embedded halfway down a page would swallow the scroll of the page
 * it is on the moment the pointer crossed it, and offer a toolbar for a drawing the reader is not
 * editing. So an embed is the scene rendered to SVG — text stays text, it scales to the column it is
 * in, it costs no interaction — and editing it means opening it, which is one click on the card's
 * title.
 *
 * The same component is the export projection (§5). A PDF of a drawing and a drawing in a page are
 * the same question with the same answer, and `data-export-ready` is the only thing that differs: the
 * render service waits for it before it screenshots the page.
 */

const props = defineProps<{ ctx: ContainerContext }>();

/** How tall a quoted drawing may get. Matched in `style.css`, which caps the picture itself too. */
const MAX_BLOCK_SIZE = "32rem";

const frame = useTemplateRef<HTMLDivElement>("frame");
const ready = ref(false);
/**
 * The shape of the picture, known **before** it is drawn — and the whole of the fix for a card that
 * flashed.
 *
 * Drawing one costs a dynamic import of Excalidraw, the blobs of every image on the canvas, and an
 * SVG export: a second or so, during which this card had no content, collapsed to nothing, and then
 * jumped to its full height. A chat room full of them opened as a stack of empty bars that popped one
 * after another, shoving the conversation each time. The scene knows its own size (`sceneBounds`), so
 * the box is the right size from the first frame and the picture arrives *into* it.
 */
const shape = ref<{ width: number; height: number }>();
const empty = ref(false);
const failure = ref<string>();

let stopRemote: (() => void) | undefined;
let pending: ReturnType<typeof setTimeout> | undefined;
let generation = 0;

/**
 * The scene as an SVG that scales to the box it is put in, its text in the page's fonts, and the pixel
 * size the export stamped on it before that was taken off.
 */
async function exportSvg(
    ctx: ContainerContext,
    doc: LoroDoc,
    elements: StoredElement[],
    files: BinaryFiles
): Promise<{ svg: SVGSVGElement; natural: { width: number; height: number } }> {
    const { exportScene, Fonts } = await import("@excalidraw/excalidraw");
    /*
     * **The page's fonts, not copies inlined into the picture.** By default the export embeds every
     * font the drawing uses, cut down to the glyphs it needs — and the cutting is Emscripten code
     * that builds functions with `new Function`, which the shell's CSP refuses (D4, no
     * `'unsafe-eval'`, ever). Each preview then waited a second for a subsetting worker that could
     * not start, logged two errors, and inlined the whole font anyway. The picture is only ever shown
     * in this page, so the fonts are loaded into the page instead — from this plugin's own assets
     * (`react/fonts.ts`) — and the SVG names them. A font that does not load leaves the text in a
     * fallback face rather than leaving the drawing undrawn.
     */
    await Fonts.loadElementsFonts(elements as unknown as OrderedExcalidrawElement[]).catch(() => []);
    const background = readBackground(doc);
    // "transparent" is what a drawing that never chose a colour stores, and painting it would put
    // a white rectangle in the middle of a dark page.
    const painted = background !== undefined && background !== TRANSPARENT;
    const svg = await exportScene({
        type: "svg",
        data: { elements: elements as unknown as ExportSceneData["elements"], files },
        config: {
            canvasBackgroundColor: painted ? background : false,
            // The same inversion the editor uses for a dark theme, so a drawing made in the light
            // one does not glare out of a dark page.
            theme: ctx.platform.theme.value === "dark" ? "dark" : "light",
            embedScene: false,
            padding: EXPORT_PADDING,
            skipInliningFonts: true
        }
    });

    // Sized by the box it is in rather than by the scene: `exportScene` stamps the drawing's own
    // pixel size on the root, which in a narrow column is a picture with its right-hand side cut
    // off. The `viewBox` it also stamps is what makes it scale instead.
    const natural = { width: Number(svg.getAttribute("width")), height: Number(svg.getAttribute("height")) };
    svg.removeAttribute("width");
    svg.removeAttribute("height");
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    return { svg, natural };
}

async function draw(): Promise<void> {
    const ctx = props.ctx;
    const mine = ++generation;
    try {
        const handle = await ctx.document(ctx.containerId);
        await handle.ready;
        stopRemote ??= handle.onRemoteUpdate(() => {
            // A burst of remote edits is one redraw: rendering an SVG is cheap, and doing it sixty
            // times a second while somebody else draws is not.
            clearTimeout(pending);
            pending = setTimeout(() => void draw(), 400);
        });

        const elements = readElements(handle.doc).filter((element) => !element.isDeleted);
        if (elements.length === 0) {
            empty.value = true;
            ready.value = true;
            return;
        }

        // Before anything expensive: the space this is going to need.
        shape.value = sceneBounds(elements);

        const files = await loadFiles(ctx, handle.doc);
        const { svg, natural } = await exportSvg(ctx, handle.doc, elements, files);

        const host = frame.value;
        if (!host || mine !== generation) {
            return;
        }
        /*
         * The frame is capped, not the picture.
         *
         * A tall drawing has to stop growing somewhere, and capping the *height* of an image that
         * keeps its aspect ratio leaves a band of page either side of it — margins that look like a
         * mistake, because they are one. Capping the frame instead means the picture always fills the
         * box it is given: as wide as the column, its own size, or whatever width the height limit
         * allows, whichever is smallest. `box` below is that expression; this only refreshes the
         * number it is built from.
         */
        // The exported size is the authority once it exists; until then this is `shape`'s estimate,
        // which is the same arithmetic on the same scene and agrees to within the odd rotated corner.
        shape.value = { width: natural.width, height: natural.height };
        host.replaceChildren(svg);
        empty.value = false;
        ready.value = true;
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
        // Ready either way: an export that never reports itself waits for a timeout and then fails
        // with a less useful message than the one on screen.
        ready.value = true;
        props.ctx.log.warn("the drawing could not be drawn", { error: String(error) });
    }
}

/**
 * The box, whatever is in it. `aspect-ratio` rather than a height, so a picture that is about to be
 * scaled to the column keeps the same shape the export will have; the cap is the frame's, for the
 * reason spelled out above `MAX_BLOCK_SIZE`.
 */
const box = computed(() => {
    const size = shape.value;
    if (!size || size.width <= 0 || size.height <= 0) {
        return {};
    }
    const ratio = size.width / size.height;
    // On a page, a share of the column rather than the drawing's own pixels (`embed-scale.ts`), so the
    // same drawing is the same part of the page on a phone and on a monitor. Anywhere else — a
    // hover card, an export of the drawing itself — it is still drawn at its own size at most.
    if (props.ctx.mode === "embed") {
        return {
            aspectRatio: `${size.width} / ${size.height}`,
            maxInlineSize: embedInlineSize(size.width, size.height)
        };
    }
    return {
        aspectRatio: `${size.width} / ${size.height}`,
        maxInlineSize: `min(100%, ${Math.round(size.width)}px, calc(${MAX_BLOCK_SIZE} * ${ratio}))`
    };
});

watch(
    () => props.ctx.platform.theme.value,
    () => void draw()
);

void draw();

onBeforeUnmount(() => {
    generation += 1;
    clearTimeout(pending);
    stopRemote?.();
});
</script>

<template>
    <div class="flex w-full justify-center" :data-export-ready="ready ? 'true' : 'false'" data-testid="drawing-preview">
        <p v-if="failure" class="select-none py-4 text-[0.9rem] text-muted-foreground">
            This drawing could not be shown.
        </p>
        <p v-else-if="empty" class="select-none py-4 text-[0.9rem] text-muted-foreground">
            Nothing has been drawn here yet.
        </p>
        <!-- `data-drawn` while there is nothing in it yet: the stylesheet gives the reserved box a
             quiet fill, so what shows during the second it takes to render is an empty frame of the
             right shape rather than a collapsed card. -->
        <div
            v-show="!empty && !failure"
            ref="frame"
            class="flex w-full justify-center rounded-[calc(var(--radius)-4px)] [&_svg]:h-auto [&_svg]:w-full"
            :class="!ready && 'bg-[color-mix(in_oklab,var(--muted)_45%,transparent)]'"
            :style="box"
        ></div>
    </div>
</template>
