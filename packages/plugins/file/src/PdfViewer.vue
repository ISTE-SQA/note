<script setup lang="ts">
import { openPdf, renderPage, type PDFDocumentProxy } from "./pdf";
import { onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";

/**
 * A PDF, drawn page by page into a canvas.
 *
 * There is no `<iframe>` and no `<embed>` here, and there will not be one: the shell's CSP says
 * `frame-src 'none'` precisely so that a plugin cannot put a browsing context on the page, and the
 * built-in PDF viewer is a browsing context. Rendering it ourselves is the price of that, and it also
 * means the viewer inherits the shell's theme and lives inside the plugin's shadow root like
 * everything else.
 *
 * `preview` is the compact form used by `embed` and by the export projection: the first page only,
 * scaled to the width its host gives it, no toolbar and no text layer.
 */
const props = withDefaults(defineProps<{ bytes: ArrayBuffer; preview?: boolean }>(), { preview: false });

const emit = defineEmits<{ ready: []; failed: [message: string] }>();

const frame = useTemplateRef<HTMLElement>("frame");
const canvas = useTemplateRef<HTMLCanvasElement>("canvas");
const textLayer = useTemplateRef<HTMLElement>("textLayer");

const doc = shallowRef<PDFDocumentProxy>();
const pageCount = ref(0);
const pageNumber = ref(1);
const scale = ref(1);
const failure = ref<string>();
const busy = ref(true);

/**
 * Renders are serialised through one promise chain. pdf.js refuses two concurrent render operations
 * on the same canvas, and a user holding down the zoom button produces exactly that.
 */
let chain: Promise<void> = Promise.resolve();
let disposed = false;

function enqueue(job: () => Promise<void>): void {
    chain = chain.then(async () => {
        if (disposed) {
            return;
        }
        try {
            await job();
        } catch (error) {
            failure.value = error instanceof Error ? error.message : "This PDF could not be rendered.";
            emit("failed", failure.value);
        }
    });
}

/** In `preview` the host decides the width, so the scale is derived from it rather than chosen. */
function scaleForWidth(pageWidth: number): number {
    const available = frame.value?.clientWidth ?? 0;
    return available > 0 ? available / pageWidth : 1;
}

async function draw(): Promise<void> {
    const loaded = doc.value;
    const target = canvas.value;
    if (!loaded || !target) {
        return;
    }
    busy.value = true;
    const page = await loaded.getPage(pageNumber.value);
    try {
        const effective = props.preview ? scaleForWidth(page.getViewport({ scale: 1 }).width) : scale.value;
        await renderPage(page, target, effective, props.preview ? undefined : (textLayer.value ?? undefined));
        busy.value = false;
        emit("ready");
    } finally {
        // The page's own operator list and image cache are the expensive part; a viewer that walks a
        // 300-page document without this holds all of it.
        page.cleanup();
    }
}

onMounted(() => {
    enqueue(async () => {
        const opened = await openPdf(props.bytes);
        doc.value = opened;
        pageCount.value = opened.numPages;
        await draw();
    });
});

watch([pageNumber, scale], () => enqueue(draw));

/**
 * A preview is only re-rendered when its host actually changes width, and only by enough to be worth
 * the redraw: a canvas is expensive to repaint and a pane being dragged emits a resize per frame.
 */
let observer: ResizeObserver | undefined;
onMounted(() => {
    if (!props.preview || typeof ResizeObserver === "undefined" || !frame.value) {
        return;
    }
    let lastWidth = frame.value.clientWidth;
    observer = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width ?? 0;
        if (width > 0 && Math.abs(width - lastWidth) / Math.max(lastWidth, 1) > 0.1) {
            lastWidth = width;
            enqueue(draw);
        }
    });
    observer.observe(frame.value);
});

onBeforeUnmount(() => {
    disposed = true;
    observer?.disconnect();
    // The loading task, not the document: destroying it releases the transport and the parser's
    // caches, which is where a closed PDF's memory actually is.
    void doc.value?.loadingTask.destroy();
});

function step(delta: number): void {
    pageNumber.value = Math.min(Math.max(pageNumber.value + delta, 1), Math.max(pageCount.value, 1));
}

function zoom(factor: number): void {
    scale.value = Math.min(Math.max(scale.value * factor, 0.25), 4);
}
</script>

<template>
    <div class="note-file-pdf" :data-preview="preview" data-testid="file-pdf">
        <div v-if="!preview" class="note-file-pdf-bar">
            <button type="button" :disabled="pageNumber <= 1" data-testid="file-pdf-previous" @click="step(-1)">
                Previous
            </button>
            <span class="note-file-pdf-count">Page {{ pageNumber }} of {{ pageCount || "…" }}</span>
            <button type="button" :disabled="pageNumber >= pageCount" data-testid="file-pdf-next" @click="step(1)">
                Next
            </button>
            <span class="note-file-pdf-spacer" />
            <button type="button" data-testid="file-pdf-zoom-out" @click="zoom(1 / 1.25)">Zoom out</button>
            <span class="note-file-pdf-count">{{ Math.round(scale * 100) }}%</span>
            <button type="button" data-testid="file-pdf-zoom-in" @click="zoom(1.25)">Zoom in</button>
        </div>

        <div ref="frame" class="note-file-pdf-frame">
            <p v-if="failure" class="note-file-message" data-testid="file-pdf-error">{{ failure }}</p>
            <div v-show="!failure" class="note-file-pdf-page" :data-busy="busy">
                <canvas ref="canvas" />
                <div v-if="!preview" ref="textLayer" class="textLayer" />
            </div>
        </div>
    </div>
</template>
