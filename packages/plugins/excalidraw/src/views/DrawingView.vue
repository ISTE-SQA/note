<script setup lang="ts">
// Before anything imports Excalidraw, statically or dynamically: the editor resolves its font
// sources while its own module body runs, and a bundler is free to order this plugin's code after it.
import "../react/fonts.js";
import { bindScene, type SceneBinding } from "../lib/binding.js";
import { asEmbeddable, containerFromLink, containerOf, embedSkeleton, referenceSkeleton } from "../lib/embeds.js";
import { SceneFiles } from "../lib/files.js";
import { bindPresence, type PresenceBinding } from "../lib/presence.js";
import { isEmpty, readBackground, readElements, readFiles, TRANSPARENT } from "../lib/scene.js";
import type { EditorHandle } from "../react/editor.js";
import type { ContainerContext } from "@note/plugin-api";
import type { AppState, ExcalidrawImperativeAPI, ExcalidrawInitialDataState } from "@excalidraw/excalidraw/types";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import { CONTAINER_DRAG_TYPE, decodeContainerDrag, permissionAtLeast } from "@note/protocol";
import { registerCanvas } from "../lib/canvases";
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from "vue";
import { useDropHighlight } from "@note/ui/lib/drop-highlight";

/**
 * A drawing, in a pane (§7.4).
 *
 * This component owns three lifetimes and almost no behaviour. It opens the CRDT document, mounts the
 * React island once the first snapshot has arrived, and ties the two together with `bindScene` and
 * `bindPresence`. Everything else here is the seam between the shell and an editor that knows nothing
 * about it: the theme, whether this person may edit, what a dropped container means, and where the
 * view was looking when the pane was last rebuilt.
 */

const props = defineProps<{ ctx: ContainerContext }>();

const host = useTemplateRef<HTMLDivElement>("host");
const failure = ref<string>();
const loading = ref(true);

/**
 * **The white frame between mounting and painting.**
 *
 * Excalidraw does not take `initialData` into its state until after its first render, so for two or
 * three frames the canvas is cleared with the library's default `viewBackgroundColor`, which is
 * white — measured at 58ms on a first open, and at its worst in the dark theme, where the pane goes
 * from dark to a full white rectangle and back. It is not a load: the scene is already in hand.
 *
 * So the editor is not shown at all — `opacity-0` on the element it is mounted into, leaving the pane's
 * own colour, and not the "opening" message, which has done its job by then — until it confirms it is
 * drawing the background this drawing actually has. See {@link uncover}.
 */
const settling = ref(true);

/**
 * Where the view was looking. Kept in the *view's* state rather than in a ref of this component
 * (ADR 0008), so that splitting a pane or coming back to a tab returns to the part of the canvas
 * somebody was working on — and in the *view's* rather than the document's, because where I am looking
 * is not part of the drawing.
 */
const camera = props.ctx.view.ref<{ scrollX: number; scrollY: number; zoom: number } | undefined>("camera", undefined);

const editable = computed(() => permissionAtLeast(props.ctx.permission.value, "edit") && props.ctx.mode === "full");

/** As much of an element as the badge needs: where it is, and whether it points at a container. */
type SelectableElement = { id: string; x: number; y: number; link?: string | null; customData?: unknown };

/** The selected container's badge: which container, and where over the canvas it sits. */
const badge = ref<{ containerId: string; left: number; top: number }>();
const badgeHost = useTemplateRef<HTMLDivElement>("badgeHost");

let editor: EditorHandle | undefined;
let scene: SceneBinding | undefined;
let presence: PresenceBinding | undefined;
let api: ExcalidrawImperativeAPI | undefined;
let stopSelection: (() => void) | undefined;
let stopCamera: (() => void) | undefined;
let disposeBadge: (() => void) | undefined;
let badgeFor: string | undefined;
/** Excalidraw's own bottom furniture, and the release for each — see {@link reserveChrome}. */
const reserved = new Map<HTMLElement, () => void>();
let watchingChrome: (() => void) | undefined;
let scanQueued = false;

onMounted(() => void open());

async function open(): Promise<void> {
    const ctx = props.ctx;
    try {
        const handle = await ctx.document(ctx.containerId);
        await handle.ready;
        const element = host.value;
        if (!element) {
            return;
        }

        // The whole scene, read once. Mounting an empty editor and filling it a tick later is a flash
        // of white and a scroll position that jumps, and both are avoidable: the document is here.
        const elements = readElements(handle.doc) as unknown as OrderedExcalidrawElement[];
        const background = readBackground(handle.doc);
        const initialData: ExcalidrawInitialDataState = {
            elements,
            appState: {
                // No colour of its own until somebody picks one: a transparent canvas lets the pane's
                // own surface through, so a drawing is the same colour as the product around it and
                // follows the theme without storing a decision nobody made. Excalidraw's default is
                // white, which is right in one theme and a lamp in the other. Choosing a colour is
                // still one click away — see `react/CanvasBackground.tsx`.
                viewBackgroundColor: background ?? TRANSPARENT,
                ...(camera.value ? { scrollX: camera.value.scrollX, scrollY: camera.value.scrollY } : {}),
                ...(camera.value ? ({ zoom: { value: camera.value.zoom } } as never) : {})
            },
            // Only when nobody has looked at this pane before: a saved camera is what the person left,
            // and overriding it with "fit everything" loses the place they were working on.
            scrollToContent: camera.value === undefined && !isEmpty(handle.doc)
        };

        const { mountEditor } = await import("../react/editor.js");
        loading.value = false;
        editor = mountEditor(element, {
            initialData,
            theme: ctx.platform.theme.value,
            viewMode: !editable.value,
            name: ctx.container.value.title,
            onApi: (ready) => {
                start(ready, handle);
                uncover(ready, background ?? TRANSPARENT);
            },
            onPointerUpdate: (payload) => presence?.pointer(payload.pointer, payload.button),
            onLinkOpen: (link) => {
                const target = containerFromLink(link);
                if (!target) {
                    return false;
                }
                ctx.ui.open(target);
                return true;
            },
            embedContainer: (containerId, into) => ctx.ui.embed(containerId, into, { mode: "embed", readonly: true })
        });
    } catch (error) {
        loading.value = false;
        settling.value = false;
        failure.value = error instanceof Error ? error.message : String(error);
        props.ctx.log.error("the drawing could not be opened", { error: String(error) });
    }
}

/**
 * Takes the cover off, once the editor's own state says it is drawing this drawing's background.
 *
 * Asked frame by frame rather than assumed: the API arrives from `componentDidMount`, which is before
 * `initialData` has been folded into the app state, so "the editor is up" and "the editor is showing
 * the right thing" are two different moments and only the second one is safe. One extra frame after
 * that, because the state changes before the canvas is repainted from it.
 *
 * Bounded, and never a way to lose the drawing: after a second it gives up and shows whatever is
 * there. A canvas nobody can see is a worse bug than a flash.
 */
function uncover(ready: ExcalidrawImperativeAPI, expected: string): void {
    const deadline = 60;
    let frames = 0;
    const look = (): void => {
        frames += 1;
        if (!settling.value) {
            return;
        }
        if (ready.getAppState().viewBackgroundColor === expected) {
            requestAnimationFrame(() => (settling.value = false));
            return;
        }
        if (frames >= deadline) {
            settling.value = false;
            return;
        }
        requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
}

/**
 * The editor's own furniture along the bottom of the canvas, declared to the shell (ADR 0016).
 *
 * Excalidraw draws two things down there and neither of them is ours to move: the zoom and undo island
 * on the left, and the help button in the *right* corner — which is the corner the shell floats the
 * agent's button in, so one of the two was always on top of the other. They are found by class rather
 * than declared, because they are the library's DOM; a class that disappears in a future version costs
 * a reservation that is no longer made, which is what the situation was before this existed.
 */
const CHROME = [".App-bottom-bar", ".help-icon", "footer .Island"];

function reserveChrome(): void {
    const root = host.value;
    if (!root || watchingChrome) {
        return;
    }
    const scan = (): void => {
        const found = new Set<HTMLElement>();
        for (const selector of CHROME) {
            for (const element of root.querySelectorAll<HTMLElement>(selector)) {
                found.add(element);
            }
        }
        for (const [element, release] of reserved) {
            if (!found.has(element)) {
                release();
                reserved.delete(element);
            }
        }
        for (const element of found) {
            if (!reserved.has(element)) {
                reserved.set(element, props.ctx.ui.reserve(element));
            }
        }
    };

    // Watched rather than read once. Excalidraw mounts its interface in stages — the API arrives before
    // the footer does — and it redraws that interface when the pane becomes narrow enough to count as
    // mobile. A scan on every batch of mutations is the only version of this that is right in all three
    // states, and the canvas itself is pixels, so the DOM under here barely moves.
    const observer = new MutationObserver(() => {
        if (scanQueued) {
            return;
        }
        scanQueued = true;
        requestAnimationFrame(() => {
            scanQueued = false;
            scan();
        });
    });
    observer.observe(root, { childList: true, subtree: true });
    watchingChrome = () => {
        observer.disconnect();
        for (const release of reserved.values()) {
            release();
        }
        reserved.clear();
    };
    scan();
}

/**
 * Called when the editor hands over its imperative API — once per mounted editor, and this makes
 * sure of it.
 *
 * A second call would mean a second binding on the same document: two writers diffing against two
 * sets of bookkeeping, and two file uploaders, each of which believes it is the one that has already
 * stored a picture. So an editor that hands over a *new* API takes the old one's subscriptions down
 * with it, and one that hands over the same API is ignored.
 */
function start(ready: ExcalidrawImperativeAPI, handle: Awaited<ReturnType<ContainerContext["document"]>>): void {
    const ctx = props.ctx;
    if (api === ready) {
        return;
    }
    release();
    api = ready;
    // The editor is mounted by the time it hands its API over, which is when its own furniture exists
    // to be pointed at. Called from `open()` it found nothing: React had not rendered yet.
    reserveChrome();
    const files = new SceneFiles(ctx, handle.doc, ready);
    /**
     * The two bindings are each other's other half for one thing: the stroke somebody is *still*
     * drawing. It is deliberately not in the document while it grows (`scene.ts`), so the scene
     * binding hands it out and the presence binding relays it, and on the way back the presence
     * binding hands over what everybody else is drawing and the scene binding puts it on the canvas.
     * Late-bound both ways, because each is created after the other is referred to and neither can be
     * first.
     */
    scene = bindScene({
        handle,
        api: ready,
        files,
        log: ctx.log,
        editable: () => editable.value,
        onDrawing: (element) => presence?.drawing(element)
    });
    presence = bindPresence(handle, ready, (elements) => scene?.showPeerDrawings(elements));

    // Pictures the scene already refers to. The elements arrived with `initialData`; their bytes are
    // blobs, and this is what fetches them.
    if (Object.keys(readFiles(handle.doc)).length > 0) {
        void files.hydrate();
    }

    stopSelection = ready.onChange((elements, appState) => {
        presence?.selection(Object.keys(appState.selectedElementIds));
        showBadge(elements, appState);
    });
    stopCamera = ready.onScrollChange((scrollX, scrollY, zoom) => {
        camera.value = { scrollX, scrollY, zoom: zoom.value };
        if (api) {
            showBadge(api.getSceneElementsIncludingDeleted(), api.getAppState());
        }
    });
}

/**
 * The badge over a selected container — an embed or a reference.
 *
 * Excalidraw's own answer here is the link popup, which shows the URL: for a container that is
 * `…/c/019ff…`, which tells a reader nothing and offers to let them edit it. What belongs there is the
 * thing the rest of the product uses to name a container — the shell's reference badge, with its icon,
 * its title and its one click — so this positions an element over the selection and asks the shell to
 * mount exactly that (`mode: "reference"`). The popup underneath is hidden in `theme.css`.
 */
function showBadge(elements: readonly SelectableElement[], state: AppState): void {
    const chosen = elements.filter((element) => state.selectedElementIds[element.id]);
    const only = chosen.length === 1 ? chosen[0] : undefined;
    const containerId = only ? containerOf(only) : undefined;
    if (!only || !containerId || state.editingTextElement) {
        badge.value = undefined;
        return;
    }
    // Scene coordinates to this component's own box, which is the canvas's box: what Excalidraw's
    // `sceneCoordsToViewportCoords` does, minus the page offsets we do not want here.
    badge.value = {
        containerId,
        left: (only.x + state.scrollX) * state.zoom.value,
        top: (only.y + state.scrollY) * state.zoom.value
    };
}

/**
 * Mounts the shell's badge into the floating element, and re-mounts it when the selection moves to a
 * different container. Moving the *same* one only moves the box, which is a style change.
 */
watch([badge, badgeHost], async ([current, host]) => {
    if (!current || !host) {
        disposeBadge?.();
        disposeBadge = undefined;
        badgeFor = undefined;
        return;
    }
    if (badgeFor === current.containerId) {
        return;
    }
    disposeBadge?.();
    badgeFor = current.containerId;
    disposeBadge = await props.ctx.ui.embed(current.containerId, host, { mode: "reference", readonly: true });
});

watch(
    () => props.ctx.platform.theme.value,
    (theme) => editor?.setTheme(theme)
);
watch(editable, (value) => editor?.setViewMode(!value));
watch(
    () => props.ctx.container.value.title,
    (title) => editor?.setName(title)
);

/** Everything tied to one running editor. The editor itself outlives it — see {@link start}. */
function release(): void {
    badge.value = undefined;
    disposeBadge?.();
    disposeBadge = undefined;
    badgeFor = undefined;
    stopSelection?.();
    stopCamera?.();
    presence?.destroy();
    scene?.destroy();
    stopSelection = undefined;
    stopCamera = undefined;
    presence = undefined;
    scene = undefined;
}

onBeforeUnmount(() => {
    release();
    watchingChrome?.();
    watchingChrome = undefined;
    editor?.destroy();
});

/**
 * Showing an element somebody found with `Ctrl+F` (ADR 0059).
 *
 * Two moves, and both are needed: the canvas scrolls so the element is on screen, and the element is
 * **selected** so it can be told apart from everything else that is now also on screen. A drawing is
 * two-dimensional and a viewport is a window onto it — arriving at the right coordinates with nothing
 * highlighted leaves a reader looking at a canvas and wondering which shape they were sent to.
 *
 * `fitToContent` rather than a zoom of its own: it frames the element at whatever magnification shows
 * it whole, which for a sticky note is closer than the reader was and for a frame is further away.
 */
onBeforeUnmount(
    registerCanvas(props.ctx, {
        select(elementId) {
            const element = api?.getSceneElements().find((entry) => entry.id === elementId);
            if (!api || !element) {
                // Deleted between the search and the click, or a rendering with no editor in it.
                return false;
            }
            api.setViewport({ target: element, fit: "contain", animation: true });
            api.updateScene({ appState: { selectedElementIds: { [elementId]: true } } });
            return true;
        }
    })
);

/**
 * A container dropped onto the canvas — from the sidebar, from a tab, from a block in a document
 * (ADR 0012). The gesture is the product's, so the modifier is too: **shift drops a reference**, a
 * badge naming the container, exactly as it does in a document.
 *
 * Both handlers are on the capture phase and stop the event when it is one of ours. Excalidraw has its
 * own drop handling — that is how an image file dropped on the canvas becomes a picture, which is
 * wanted — and letting a container drag reach it as well would be two handlers with one event.
 */
/** The canvas, outlined while a container dropped on it would be placed, as every drop surface is. */
const canvasPane = useTemplateRef<HTMLElement>("canvasPane");
const canvasDrop = useDropHighlight(canvasPane);

function onDragOver(event: DragEvent): void {
    const accepts = !!event.dataTransfer?.types.includes(CONTAINER_DRAG_TYPE) && editable.value;
    canvasDrop.over(event, accepts);
    if (!event.dataTransfer || !accepts) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = event.shiftKey ? "link" : "copy";
}

function onDrop(event: DragEvent): void {
    const data = event.dataTransfer?.getData(CONTAINER_DRAG_TYPE);
    const drag = data ? decodeContainerDrag(data) : undefined;
    if (!drag?.containerId || !editable.value || !api) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    void place(drag.containerId, event, event.shiftKey ? "reference" : "embed");
}

async function place(containerId: string, event: DragEvent, requested: "embed" | "reference"): Promise<void> {
    const ctx = props.ctx;
    const editorApi = api;
    if (!editorApi) {
        return;
    }
    const { convertToExcalidrawElements, viewportCoordsToSceneCoords, CaptureUpdateAction } =
        await import("@excalidraw/excalidraw");
    const at = viewportCoordsToSceneCoords({ clientX: event.clientX, clientY: event.clientY }, editorApi.getAppState());

    // An embed mounts what it points at, so a chain of them that comes back round has no bottom. The
    // platform answers from the whole embed graph; a refusal becomes the smaller thing, with a word
    // about why — the same trade the document editor makes.
    let mode = requested;
    if (mode === "embed" && !(await ctx.containers.canEmbed(ctx.containerId, containerId))) {
        ctx.ui.toast("Added as a reference instead", {
            kind: "info",
            description: "Embedding this container here would put the drawing inside itself."
        });
        mode = "reference";
    }

    let title = "Container";
    if (mode === "reference") {
        try {
            title = (await ctx.containers.get(containerId)).title || title;
        } catch {
            // A container this person may not read still drops as a badge; the shell decides what a
            // reference to it says, not this plugin.
        }
    }

    const skeleton = mode === "embed" ? embedSkeleton(containerId, at) : referenceSkeleton(containerId, title, at);
    const built = convertToExcalidrawElements([skeleton as never]);
    const created = mode === "embed" ? asEmbeddable(built) : built;
    editorApi.updateScene({
        elements: [...editorApi.getSceneElementsIncludingDeleted(), ...created],
        captureUpdate: CaptureUpdateAction.IMMEDIATELY
    });
    editorApi.setActiveTool({ type: "selection" });
    scene?.flush();
}

/**
 * The two states that stand in front of the canvas — "opening" and "this could not be opened" — are
 * the same surface, so they are named once.
 *
 * `z-10` puts them above the canvas layers (1–3) and the editor's own interface (4) and below its
 * modals (1000). The number is load-bearing: at `z-1` they sit on the layer Excalidraw gives its static
 * canvas (`--zIndex-canvas: 1`), and a tie is broken by document order, which the canvas always wins
 * because it is mounted into the host *below* these. That is how a cover can be in the DOM, the right
 * size and the right colour, and paint underneath the thing it exists to hide.
 */
const curtain =
    "absolute inset-0 z-10 flex select-none flex-col items-center justify-center gap-[0.35rem] bg-background text-[0.9rem] text-muted-foreground";
</script>

<template>
    <div
        ref="canvasPane"
        class="relative size-full bg-background"
        :data-note-dropping="canvasDrop.dropping.value || undefined"
        @dragover.capture="onDragOver"
        @drop.capture="onDrop"
    >
        <div v-if="failure" :class="curtain" data-slot="drawing-curtain">
            <p>This drawing could not be opened.</p>
            <p class="max-w-[32rem] select-text text-center text-[0.8rem]">{{ failure }}</p>
        </div>
        <div v-else-if="loading" :class="curtain" data-slot="drawing-curtain">Opening the canvas…</div>
        <!-- The frames between "mounted" and "painted": the editor is *not shown*, rather than covered
             by a rectangle of the pane's colour. A cover has to win a stacking contest against the very
             thing it hides, and it lost that contest silently for weeks — see `curtain`. Opacity has no
             contest to win: it applies to the whole subtree at once and nothing inside can opt out of
             it, which `visibility` cannot say (Excalidraw's own stylesheet sets `visibility: visible` in
             several places). The pane's `bg-background` is what shows through, which is the colour the
             cover was painting anyway. Wordless: by here the wait is over, and a message that appears
             for two frames is its own flash. -->
        <div ref="host" class="size-full" :class="{ 'opacity-0': settling }" data-slot="drawing-surface"></div>
        <!-- What a selected container is called, above it. Positioned by the canvas's own arithmetic;
             the badge itself is the shell's, mounted into this element. -->
        <div
            v-if="badge"
            ref="badgeHost"
            class="absolute z-5 max-w-[22rem] -translate-y-[calc(100%+0.4rem)]"
            :style="{ left: `${badge.left}px`, top: `${badge.top}px` }"
        ></div>
    </div>
</template>
