<script setup lang="ts">
// Before anything imports Excalidraw, statically or dynamically: the editor resolves its font
// sources while its own module body runs, and a bundler is free to order this plugin's code after it.
import "./react/fonts.js";
import { loadFiles } from "./files.js";
import { readBackground, readElements, TRANSPARENT } from "./scene.js";
import type { ContainerContext } from "@note/plugin-api";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import { onBeforeUnmount, ref, useTemplateRef, watch } from "vue";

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
const empty = ref(false);
const failure = ref<string>();

let stopRemote: (() => void) | undefined;
let pending: ReturnType<typeof setTimeout> | undefined;
let generation = 0;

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

        const files = await loadFiles(ctx, handle.doc);
        const { exportToSvg } = await import("@excalidraw/excalidraw");
        const background = readBackground(handle.doc);
        // "transparent" is what a drawing that never chose a colour stores, and painting it would put
        // a white rectangle in the middle of a dark page.
        const painted = background !== undefined && background !== TRANSPARENT;
        const svg = await exportToSvg({
            elements: elements as unknown as OrderedExcalidrawElement[],
            appState: {
                exportBackground: painted,
                ...(painted ? { viewBackgroundColor: background } : {}),
                // The same inversion the editor uses for a dark theme, so a drawing made in the light
                // one does not glare out of a dark page.
                exportWithDarkMode: ctx.platform.theme.value === "dark",
                exportEmbedScene: false
            },
            files,
            exportPadding: 8
        });

        // Sized by the box it is in rather than by the scene: `exportToSvg` stamps the drawing's own
        // pixel size on the root, which in a narrow column is a picture with its right-hand side cut
        // off. The `viewBox` it also stamps is what makes it scale instead.
        const natural = { width: Number(svg.getAttribute("width")), height: Number(svg.getAttribute("height")) };
        svg.removeAttribute("width");
        svg.removeAttribute("height");
        svg.setAttribute("preserveAspectRatio", "xMidYMid meet");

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
         * allows, whichever is smallest.
         */
        const ratio = natural.width > 0 && natural.height > 0 ? natural.width / natural.height : 0;
        host.style.maxInlineSize =
            ratio > 0 ? `min(100%, ${Math.round(natural.width)}px, calc(${MAX_BLOCK_SIZE} * ${ratio}))` : "100%";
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
        <p v-if="failure" class="py-4 text-[0.9rem] text-muted-foreground">This drawing could not be shown.</p>
        <p v-else-if="empty" class="py-4 text-[0.9rem] text-muted-foreground">Nothing has been drawn here yet.</p>
        <div
            v-show="!empty && !failure"
            ref="frame"
            class="flex w-full justify-center [&_svg]:h-auto [&_svg]:w-full"
        ></div>
    </div>
</template>
