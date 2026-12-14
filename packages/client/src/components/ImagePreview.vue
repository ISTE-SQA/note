<script setup lang="ts">
import { openContainer } from "@/components/search/navigate";
import { downloadImage } from "@/lib/image-download";
import { closePreview, pendingPreview, stepPreview } from "@/state/lightbox";
import { ChevronLeft, ChevronRight, Download, ExternalLink, Minus, Plus, Scan, X } from "@lucide/vue";
import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from "reka-ui";
import { ImageMenu } from "@note/ui/image-menu";
import {
    clampPan,
    clampScale,
    distance,
    fitScale,
    midpoint,
    panAbout,
    pinchPan,
    TAP_SLOP,
    wheelZoomFactor,
    zoomInTarget,
    type Point,
    type Size
} from "@/lib/image-zoom";
import { useResizeObserver } from "@vueuse/core";
import { toast } from "vue-sonner";
import { computed, ref, watch } from "vue";

/**
 * A picture at the size of the window, over everything — for every place the product shows one: a
 * screenshot in a chat, a photograph in a mail, a diagram in a document, a file's own thumbnail.
 *
 * Mounted once in `App.vue` and driven by `state/lightbox.ts`, because a plugin can only draw inside
 * its pane and this has to cover the whole window. The only picture that does *not* open it is a file
 * container's own view: that is already the picture, at the size of the pane, and a viewer over a
 * viewer is a second Escape to press.
 *
 * ## What it does, and what it deliberately does not
 *
 * **Two zoom states, not a slider.** Fit, and closer (actual size, or twice the fit for a picture
 * smaller than the window); a click — a double tap on a phone — toggles between them about the point
 * clicked, and the buttons, Ctrl+wheel and a pinch go anywhere in between for the cases where neither
 * is right. Everything a person does
 * to a photograph in a viewer is one of those two — see the whole thing, or look closely at part of it
 * — and a control that offers 37% offers a decision nobody wanted to make.
 *
 * **Panning is a drag** — the left button or one finger — and only while the picture is bigger than
 * the window. The cursor says which
 * of the two it is (`zoom-in`, `grab`, `grabbing`), because a picture that can be dragged and one that
 * cannot look identical.
 *
 * **A gallery has arrows and a counter.** Everything on the page it came from is in the list, so a
 * mail with eight screenshots is eight pictures rather than eight round trips through Escape.
 *
 * **And a download**, because a picture somebody sent is often one they want to keep.
 *
 * No rotate, no slideshow, no filmstrip. The frequency of wanting them here is not zero, but it is a
 * long way below the cost of a viewer that has a toolbar.
 */

const open = computed({
    get: () => pendingPreview.value !== undefined,
    set: (value: boolean) => {
        if (!value) {
            closePreview();
        }
    }
});

/**
 * What had the focus when the viewer opened, so that closing it can hand the focus back **without
 * moving the page under the reader**.
 *
 * Reka restores the focus itself when a dialog closes, and does it with a plain `focus()`. For every
 * other dialog in the product that is exactly right, because what opened it was a button: focusing a
 * button that is already on screen scrolls nothing. This one is opened by clicking a picture, and the
 * element that had the focus is then `.cm-content` — **one element as tall as the whole document**. A
 * browser asked to focus that scrolls it into view from its top, so closing the viewer threw the
 * reader back to the first line of a page they were halfway down, and the picture they had been
 * looking at was then a screen and a half below them. Reported 2026-09-21.
 *
 * **Only when the backdrop was clicked**, measured the same day: Escape and the ✕ leave the page
 * exactly where it was. Those two go out through reka's own dismissal with the focus still inside the
 * dialog, and the backdrop is this component's `@click.self` — a different order, arriving at the same
 * restore from a different place. Which is why the fix is on the restore rather than on the click: the
 * two paths that happen to be harmless today are harmless by accident.
 *
 * So the restore is taken over rather than switched off — preventing the default on its own leaves the
 * focus on `<body>`, and the next thing typed then goes nowhere. `preventScroll` is the whole
 * difference between the two.
 *
 * The focus arrives back a moment later rather than at once: the viewer fades out, and until it is
 * gone its focus trap keeps pulling the focus back inside itself. That is why `e2e/pictures.spec.ts`
 * polls for it instead of reading it straight after the close.
 *
 * Read through the shadow roots, because that is where the focus nearly always is here: `activeElement`
 * on the document answers with the *host* of the root the focus is in, which for a picture in a
 * document is the pane rather than the editor.
 */
let cameFrom: HTMLElement | undefined;

function focusedNow(): HTMLElement | undefined {
    let element: Element | null = document.activeElement;
    while (element?.shadowRoot?.activeElement) {
        element = element.shadowRoot.activeElement;
    }
    return element instanceof HTMLElement && element !== document.body ? element : undefined;
}

watch(open, (showing) => {
    if (showing) {
        cameFrom = focusedNow();
    }
});

function onCloseAutoFocus(event: Event): void {
    event.preventDefault();
    cameFrom?.focus({ preventScroll: true });
    cameFrom = undefined;
}

const current = computed(() => {
    const preview = pendingPreview.value;
    return preview ? preview.images[preview.index] : undefined;
});
const count = computed(() => pendingPreview.value?.images.length ?? 0);
const at = computed(() => (pendingPreview.value?.index ?? 0) + 1);

/** 1 is actual size; `fit` is the picture scaled down to the window, which is where it opens. */
const zoom = ref(1);
const fitting = ref(true);
const pan = ref<Point>({ x: 0, y: 0 });
const dragging = ref(false);

/** Natural size, once the browser knows it: what decides whether zooming in is even possible. */
const natural = ref<Size>();
const frame = ref<HTMLElement>();

/**
 * The frame's content box — what a fitted picture fills — kept current by an observer rather than
 * read once, so a window resized with the viewer open fits the picture to the new size.
 */
const box = ref<Size>({ width: 0, height: 0 });
const FRAME_PADDING = 16;
useResizeObserver(frame, () => measure());

function measure(): void {
    const element = frame.value;
    if (element) {
        box.value = {
            width: Math.max(0, element.clientWidth - 2 * FRAME_PADDING),
            height: Math.max(0, element.clientHeight - 2 * FRAME_PADDING)
        };
    }
}

function centre(): Point {
    const rect = frame.value?.getBoundingClientRect();
    return rect ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : { x: 0, y: 0 };
}

/**
 * The scale the picture is *shown* at while fitted — natural size scaled down to the frame.
 *
 * Leaving fit has to start from here rather than from 1, or the first notch of a zoom is a jump from
 * "the whole of a 4000px screenshot" to a quarter of one corner of it.
 */
const fittedScale = computed(() => (natural.value ? fitScale(natural.value, box.value) : 1));

/** The scale on screen, fitted or not. */
const shown = (): number => (fitting.value ? fittedScale.value : zoom.value);

/** Whether the picture at its current zoom is larger than the space it is shown in. */
const overflowing = computed(() => {
    const size = natural.value;
    if (!size || fitting.value) {
        return false;
    }
    return size.width * zoom.value > box.value.width + 1 || size.height * zoom.value > box.value.height + 1;
});

function reset(): void {
    zoom.value = 1;
    fitting.value = true;
    pan.value = { x: 0, y: 0 };
    natural.value = undefined;
    endGesture();
}

// A new picture always opens fitted: carrying a zoom from the last one lands somebody in the middle
// of an image they have not seen yet.
watch(current, reset);

function onLoad(event: Event): void {
    const image = event.target as HTMLImageElement;
    measure();
    natural.value = { width: image.naturalWidth, height: image.naturalHeight };
}

function toFit(): void {
    fitting.value = true;
    zoom.value = 1;
    pan.value = { x: 0, y: 0 };
}

/** Pan, kept over the frame (`clampPan`). */
function setPan(next: Point): void {
    pan.value = natural.value ? clampPan(next, natural.value, zoom.value, box.value) : next;
}

/**
 * Zooms to a scale, keeping a point of the picture under a point of the window.
 *
 * Without the anchor, zooming always grows from the centre — so looking closely at the top left corner
 * of a screenshot means zoom, drag, zoom, drag. With it, Ctrl-scroll over a detail keeps that detail
 * under the pointer, which is what every map and every image viewer does.
 *
 * Fit is the floor: zooming out past it lands on fit, which is the one smaller size anybody wants.
 */
function applyZoom(next: number, anchor?: Point): void {
    const previous = shown();
    const scale = clampScale(next);
    if (scale <= fittedScale.value + 1e-3) {
        toFit();
        return;
    }
    const from = fitting.value ? { x: 0, y: 0 } : pan.value;
    fitting.value = false;
    zoom.value = scale;
    setPan(anchor ? panAbout(anchor, centre(), from, previous, scale) : from);
}

/** Fit ↔ closer, about a point when there is one: the click toggles, as the cursor says. */
function toggleZoom(anchor?: Point): void {
    if (fitting.value || zoom.value <= fittedScale.value + 1e-3) {
        applyZoom(zoomInTarget(fittedScale.value), anchor);
    } else {
        toFit();
    }
}

function step(by: number): void {
    applyZoom(shown() + by);
}

/** One picture per gesture: a trackpad's inertia is thirty events, not thirty pictures. */
let lastStep = 0;
let scrolled = 0;

/**
 * The wheel, which means three different things and says which by what is under it.
 *
 * - **Ctrl (or ⌘) held: zoom**, around the pointer — and a trackpad pinch is this too, which is how
 *   Chromium delivers one. The factor is the pinch's own (`wheelZoomFactor`), so the picture follows
 *   the fingers. That gesture is the browser's page zoom everywhere else, so the event is taken
 *   rather than shared.
 * - **A picture larger than the window: pan.** Scrolling something that does not fit means moving it,
 *   and stepping to the next picture there would throw away the zoom somebody just set up.
 * - **Otherwise: the next picture, or the previous one.** Which is what a wheel does in a gallery.
 */
function onWheel(event: WheelEvent): void {
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
        applyZoom(shown() * wheelZoomFactor(event.deltaY, event.deltaMode), { x: event.clientX, y: event.clientY });
        return;
    }
    if (overflowing.value) {
        setPan({ x: pan.value.x - event.deltaX, y: pan.value.y - event.deltaY });
        return;
    }
    if (count.value < 2) {
        return;
    }
    const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
    if (event.timeStamp - lastStep < 350) {
        return;
    }
    scrolled += delta;
    if (Math.abs(scrolled) < 30) {
        return;
    }
    stepPreview(Math.sign(scrolled));
    scrolled = 0;
    lastStep = event.timeStamp;
}

// --- pointers: click, drag, tap, double tap, pinch -----------------------------------------------

/**
 * Every pointer on the frame, mouse and fingers alike, handled here rather than by `click`.
 *
 * `click` could not tell the two apart and did not work: the movement check compared the click with
 * where the last *drag* began, which was never set while the picture was fitted, so every click on a
 * fitted picture measured as a drag from the corner of the window and zoomed nothing. And on a phone
 * the picture had no `touch-action`, so one finger was the browser's scroll — cancelled before it was
 * a drag — and a pinch was two separate one-finger drags overwriting each other's start, which is the
 * "only moves with two fingers, badly" that was reported.
 *
 * - **One pointer that does not move** is a click: on the picture it toggles the zoom about that point
 *   (with a mouse at once; with a finger on the second tap, because a single tap on a phone is too
 *   easily a touch that meant nothing), and on the backdrop it closes.
 * - **One pointer that moves** pans a zoomed picture — left button or one finger. On a phone, a
 *   sideways swipe across a fitted picture steps the gallery.
 * - **Two fingers** pinch: the scale follows the distance between them and the picture point under
 *   their midpoint follows the midpoint, so they pan as they zoom.
 *
 * The frame is `touch-action: none`, which is what hands every one of these to the page instead of to
 * the browser; `index.html` already forbids the page zoom a pinch would otherwise be.
 */
const pointers = new Map<number, Point>();

interface Single {
    id: number;
    start: Point;
    startPan: Point;
    onImage: boolean;
    touch: boolean;
    /** Moved past the slop, or was part of a pinch: no longer a tap. */
    moved: boolean;
}

interface Pinch {
    distance: number;
    mid: Point;
    scale: number;
    pan: Point;
}

let single: Single | undefined;
let pinch: Pinch | undefined;
let lastTap: { at: number; point: Point } | undefined;

function startPinch(): void {
    const [a, b] = [...pointers.values()];
    if (!a || !b) {
        return;
    }
    pinch = {
        distance: Math.max(1, distance(a, b)),
        mid: midpoint(a, b),
        scale: shown(),
        pan: fitting.value ? { x: 0, y: 0 } : { ...pan.value }
    };
    if (single) {
        single.moved = true;
    }
    dragging.value = false;
}

function endGesture(): void {
    pointers.clear();
    single = undefined;
    pinch = undefined;
    dragging.value = false;
}

function onPointerDown(event: PointerEvent): void {
    if (event.pointerType === "mouse" && event.button !== 0) {
        return;
    }
    if (pointers.size >= 2) {
        return;
    }
    const point = { x: event.clientX, y: event.clientY };
    pointers.set(event.pointerId, point);
    // A finger is captured to what it went down on by the browser already, and the picture's long-press
    // menu has to go on seeing its moves; a mouse is captured here so a drag survives leaving the frame.
    if (event.pointerType === "mouse") {
        frame.value?.setPointerCapture(event.pointerId);
    }
    if (pointers.size === 2) {
        startPinch();
        return;
    }
    single = {
        id: event.pointerId,
        start: point,
        startPan: { ...pan.value },
        onImage: event.target instanceof HTMLImageElement,
        touch: event.pointerType !== "mouse",
        moved: false
    };
}

function onPointerMove(event: PointerEvent): void {
    if (!pointers.has(event.pointerId)) {
        return;
    }
    const point = { x: event.clientX, y: event.clientY };
    pointers.set(event.pointerId, point);

    if (pinch && pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        if (!a || !b) {
            return;
        }
        // Below fit is allowed while the fingers are down, so the gesture does not stick at the floor;
        // letting go there settles back to fit.
        const scale = Math.max(clampScale((pinch.scale * distance(a, b)) / pinch.distance), fittedScale.value * 0.5);
        fitting.value = false;
        zoom.value = scale;
        pan.value = pinchPan(pinch.mid, pinch.pan, pinch.scale, midpoint(a, b), scale, centre());
        return;
    }

    if (!single || single.id !== event.pointerId) {
        return;
    }
    const dx = point.x - single.start.x;
    const dy = point.y - single.start.y;
    if (!single.moved && Math.hypot(dx, dy) > TAP_SLOP) {
        single.moved = true;
    }
    if (single.moved && overflowing.value) {
        dragging.value = true;
        setPan({ x: single.startPan.x + dx, y: single.startPan.y + dy });
    }
}

/** A pinch let go of: the zoom settles, and a finger still down carries on as a drag. */
function endPinch(): void {
    pinch = undefined;
    settle();
    // The finger still down carries on as a drag from where it is now, and is not a tap.
    const [id, rest] = [...pointers.entries()][0] ?? [];
    single =
        id !== undefined && rest
            ? { id, start: rest, startPan: { ...pan.value }, onImage: false, touch: true, moved: true }
            : undefined;
}

/** A moved press let go at `point`: a clear sideways touch swipe over a fitted picture steps the gallery. */
function swipeGallery(gesture: Single, point: Point): void {
    // A swipe across a fitted picture on a phone is the gallery's: the arrows are small targets there.
    const dx = point.x - gesture.start.x;
    const dy = point.y - gesture.start.y;
    if (gesture.touch && fitting.value && count.value > 1 && Math.abs(dx) > 60 && Math.abs(dx) > 1.5 * Math.abs(dy)) {
        stepPreview(dx < 0 ? 1 : -1);
    }
}

function onPointerUp(event: PointerEvent): void {
    if (!pointers.delete(event.pointerId)) {
        return;
    }
    if (frame.value?.hasPointerCapture(event.pointerId)) {
        frame.value.releasePointerCapture(event.pointerId);
    }

    if (pinch) {
        endPinch();
        return;
    }

    const gesture = single;
    single = undefined;
    dragging.value = false;
    if (!gesture || gesture.id !== event.pointerId || event.type === "pointercancel") {
        return;
    }
    const point = { x: event.clientX, y: event.clientY };

    if (gesture.moved) {
        swipeGallery(gesture, point);
        return;
    }

    if (!gesture.onImage) {
        // The backdrop closes. The picture does not: a click on it zooms, and a viewer that shuts when
        // somebody clicks what they are looking at is a viewer that shuts by accident.
        closePreview();
        return;
    }
    if (!gesture.touch) {
        toggleZoom(point);
        return;
    }
    const now = event.timeStamp;
    if (lastTap && now - lastTap.at < 350 && distance(lastTap.point, point) < 40) {
        lastTap = undefined;
        toggleZoom(point);
    } else {
        lastTap = { at: now, point };
    }
}

/** Where a pinch is let go: back to fit if it ended below it, and the picture kept over the frame. */
function settle(): void {
    if (fitting.value) {
        return;
    }
    if (zoom.value <= fittedScale.value + 1e-3) {
        toFit();
    } else {
        setPan(pan.value);
    }
}

function onKeydown(event: KeyboardEvent): void {
    switch (event.key) {
        case "ArrowRight":
            event.preventDefault();
            stepPreview(1);
            return;
        case "ArrowLeft":
            event.preventDefault();
            stepPreview(-1);
            return;
        case "+":
        case "=":
            event.preventDefault();
            step(0.25);
            return;
        case "-":
            event.preventDefault();
            step(-0.25);
            return;
        case "0":
            event.preventDefault();
            toggleZoom();
            return;
        default:
            return;
    }
}

async function openTheContainer(): Promise<void> {
    const containerId = current.value?.containerId;
    if (!containerId) {
        return;
    }
    // Whatever the focus was on belongs to the surface being left; the tab about to open wants it.
    cameFrom = undefined;
    closePreview();
    /**
     * `exact` (ADR 0028). This control's whole promise is the **file's own view** — its size, its
     * type, its download — and a picture is nearly always embedded in something that captures: a
     * page, a mail, a chat room. Capturing here would answer "show me this file" with the page it
     * happens to be on, which is the place the reader just came from.
     */
    await openContainer(containerId, { exact: true });
}

/** The transform, as one string: scale and pan, with fit expressed as "no scale at all". */
const style = computed(() => ({
    transform: fitting.value ? undefined : `translate(${pan.value.x}px, ${pan.value.y}px) scale(${zoom.value})`,
    cursor: cursor.value
}));

const cursor = computed(() => {
    if (fitting.value) {
        return "zoom-in";
    }
    if (!overflowing.value) {
        return "zoom-out";
    }
    return dragging.value ? "grabbing" : "grab";
});

/** Saves the picture showing as a file (`lib/image-download.ts`). */
function download(): void {
    if (current.value) {
        downloadImage(current.value);
    }
}

function copied(ok: boolean): void {
    if (ok) {
        toast.success("Image copied");
    } else {
        toast.error("Could not copy the image", { description: "This device did not let it onto the clipboard." });
    }
}
</script>

<template>
    <DialogRoot v-model:open="open">
        <DialogPortal>
            <DialogOverlay
                class="fixed inset-0 z-[80] bg-black/90 backdrop-blur-[2px] data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
            />
            <!-- `app-no-drag` because the viewer covers the tab strip, and in the desktop app the tab
                 strip is a window drag region. Chromium works out drag regions from the CSS alone and
                 never asks what is painted on top, so the strip's forty pixels went on moving the
                 window under the viewer: on Windows only the bottom part of each control row button,
                 below the window buttons, took a click. A no-drag box later in the document cuts a
                 hole in the region, which is how `DownloadsButton` does the same thing. -->
            <DialogContent
                class="app-no-drag fixed inset-0 z-[80] flex flex-col outline-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
                data-slot="image-preview"
                @keydown="onKeydown"
                @close-auto-focus="onCloseAutoFocus"
            >
                <DialogTitle class="sr-only">{{ current?.caption || current?.alt || "Image" }}</DialogTitle>
                <DialogDescription class="sr-only">
                    Press Escape to close. Arrow keys step through the pictures on this page.
                </DialogDescription>

                <!-- The controls float on the picture rather than sitting in a bar above it: a bar
                     costs the same height on every image, and the tall ones need it most.

                     Kept clear of the window's own buttons (`lib/window-controls.ts`). In the desktop
                     app minimise, maximise and close are drawn by the operating system over the page's
                     top corner, and this row sits in exactly that corner: on Windows the viewer's X and
                     the window's X were a few pixels apart, so closing the picture could close Note.
                     Both properties are 0px in a browser. -->
                <div
                    class="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-start gap-2 py-3 pr-[calc(0.75rem+var(--note-controls-right,0px))] pl-[calc(0.75rem+var(--note-controls-left,0px))]"
                >
                    <p
                        class="pointer-events-auto min-w-0 flex-1 truncate rounded-md bg-black/40 px-2.5 py-1.5 text-sm text-white/90"
                    >
                        {{ current?.caption || current?.alt || "" }}
                    </p>
                    <div class="pointer-events-auto flex items-center gap-1 rounded-md bg-black/40 p-1 text-white">
                        <button
                            type="button"
                            class="flex size-8 items-center justify-center rounded hover:bg-white/15"
                            aria-label="Zoom out"
                            @click="step(-0.25)"
                        >
                            <Minus class="size-4" />
                        </button>
                        <span class="min-w-11 text-center text-xs tabular-nums" data-testid="image-preview-zoom">
                            {{ fitting ? "Fit" : `${Math.round(zoom * 100)}%` }}
                        </span>
                        <button
                            type="button"
                            class="flex size-8 items-center justify-center rounded hover:bg-white/15"
                            aria-label="Zoom in"
                            @click="step(0.25)"
                        >
                            <Plus class="size-4" />
                        </button>
                        <button
                            type="button"
                            class="flex size-8 items-center justify-center rounded hover:bg-white/15"
                            :aria-label="fitting ? 'Actual size' : 'Fit to the window'"
                            @click="toggleZoom"
                        >
                            <Scan class="size-4" />
                        </button>
                        <button
                            type="button"
                            class="flex size-8 items-center justify-center rounded hover:bg-white/15"
                            aria-label="Download"
                            data-testid="image-preview-download"
                            @click="download"
                        >
                            <Download class="size-4" />
                        </button>
                        <button
                            v-if="current?.containerId"
                            type="button"
                            class="flex size-8 items-center justify-center rounded hover:bg-white/15"
                            aria-label="Open this file"
                            data-testid="image-preview-open"
                            @click="openTheContainer"
                        >
                            <ExternalLink class="size-4" />
                        </button>
                        <button
                            type="button"
                            class="flex size-8 items-center justify-center rounded hover:bg-white/15"
                            aria-label="Close"
                            data-testid="image-preview-close"
                            @click="closePreview"
                        >
                            <X class="size-4" />
                        </button>
                    </div>
                </div>

                <!-- Every pointer is the frame's (`onPointerDown` and below): the backdrop closes, the
                     picture zooms, and drags and pinches move it. -->
                <div
                    ref="frame"
                    class="flex min-h-0 flex-1 touch-none items-center justify-center overflow-hidden p-4"
                    data-testid="image-preview-frame"
                    @wheel="onWheel"
                    @pointerdown="onPointerDown"
                    @pointermove="onPointerMove"
                    @pointerup="onPointerUp"
                    @pointercancel="onPointerUp"
                >
                    <!-- Above the viewer's own layer (`z-[80]`), or the menu opens under the dim. -->
                    <ImageMenu v-if="current" content-class="z-[90]" @copied="copied">
                        <img
                            :src="current.src"
                            :alt="current.alt ?? current.caption ?? ''"
                            :class="[
                                'select-none',
                                fitting ? 'max-h-full max-w-full object-contain' : 'max-h-none max-w-none'
                            ]"
                            :style="style"
                            draggable="false"
                            data-testid="image-preview-image"
                            @load="onLoad"
                        />
                    </ImageMenu>
                </div>

                <!--
                    On the edges, not only under the picture: that is where the pointer already is when
                    somebody is looking at a wide photograph, and a control at the bottom of a 1400px
                    window is a journey. Hidden at the ends rather than disabled — an arrow pointing at
                    nothing is a control that looks broken.
                -->
                <template v-if="count > 1">
                    <button
                        v-if="at > 1"
                        type="button"
                        class="absolute top-1/2 left-3 flex size-11 -translate-y-1/2 items-center justify-center rounded-full bg-black/40 text-white hover:bg-white/20"
                        aria-label="Previous image"
                        data-testid="image-preview-previous"
                        @click="stepPreview(-1)"
                    >
                        <ChevronLeft class="size-6" />
                    </button>
                    <button
                        v-if="at < count"
                        type="button"
                        class="absolute top-1/2 right-3 flex size-11 -translate-y-1/2 items-center justify-center rounded-full bg-black/40 text-white hover:bg-white/20"
                        aria-label="Next image"
                        data-testid="image-preview-next"
                        @click="stepPreview(1)"
                    >
                        <ChevronRight class="size-6" />
                    </button>
                    <p
                        class="pointer-events-none shrink-0 pb-3 text-center text-sm tabular-nums text-white/80"
                        data-testid="image-preview-gallery"
                    >
                        {{ at }} / {{ count }}
                    </p>
                </template>
            </DialogContent>
        </DialogPortal>
    </DialogRoot>
</template>
