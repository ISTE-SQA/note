<script setup lang="ts">
// Before anything imports Excalidraw, statically or dynamically: the editor resolves its font
// sources while its own module body runs, and a bundler is free to order this plugin's code after it.
import "./react/fonts.js";
import { bindScene, type SceneBinding } from "./binding.js";
import { containerFromLink, embedSkeleton, referenceSkeleton } from "./embeds.js";
import { SceneFiles } from "./files.js";
import { bindPresence, type PresenceBinding } from "./presence.js";
import { isEmpty, readBackground, readElements, readFiles } from "./scene.js";
import type { EditorHandle } from "./react/editor.js";
import type { ContainerContext } from "@note/plugin-api";
import type { ExcalidrawImperativeAPI, ExcalidrawInitialDataState } from "@excalidraw/excalidraw/types";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import { CONTAINER_DRAG_TYPE, decodeContainerDrag, permissionAtLeast } from "@note/protocol";
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from "vue";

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
 * Where the view was looking. Kept in the *view's* state rather than in a ref of this component
 * (ADR 0013), so that splitting a pane or coming back to a tab returns to the part of the canvas
 * somebody was working on — and in the *view's* rather than the document's, because where I am looking
 * is not part of the drawing.
 */
const camera = props.ctx.view.ref<{ scrollX: number; scrollY: number; zoom: number } | undefined>("camera", undefined);

const editable = computed(() => permissionAtLeast(props.ctx.permission.value, "edit") && props.ctx.mode === "full");

let editor: EditorHandle | undefined;
let scene: SceneBinding | undefined;
let presence: PresenceBinding | undefined;
let api: ExcalidrawImperativeAPI | undefined;
let stopSelection: (() => void) | undefined;
let stopCamera: (() => void) | undefined;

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
                ...(background ? { viewBackgroundColor: background } : {}),
                ...(camera.value ? { scrollX: camera.value.scrollX, scrollY: camera.value.scrollY } : {}),
                ...(camera.value ? ({ zoom: { value: camera.value.zoom } } as never) : {})
            },
            // Only when nobody has looked at this pane before: a saved camera is what the person left,
            // and overriding it with "fit everything" loses the place they were working on.
            scrollToContent: camera.value === undefined && !isEmpty(handle.doc)
        };

        const { mountEditor } = await import("./react/editor.js");
        loading.value = false;
        editor = mountEditor(element, {
            initialData,
            theme: ctx.platform.theme.value,
            viewMode: !editable.value,
            name: ctx.container.value.title,
            onApi: (ready) => start(ready, handle),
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
        failure.value = error instanceof Error ? error.message : String(error);
        props.ctx.log.error("the drawing could not be opened", { error: String(error) });
    }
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
    const files = new SceneFiles(ctx, handle.doc, ready);
    scene = bindScene({ handle, api: ready, files, log: ctx.log, editable: () => editable.value });
    presence = bindPresence(handle, ready);

    // Pictures the scene already refers to. The elements arrived with `initialData`; their bytes are
    // blobs, and this is what fetches them.
    if (Object.keys(readFiles(handle.doc)).length > 0) {
        void files.hydrate();
    }

    stopSelection = ready.onChange((_elements, appState) => {
        presence?.selection(Object.keys(appState.selectedElementIds));
    });
    stopCamera = ready.onScrollChange((scrollX, scrollY, zoom) => {
        camera.value = { scrollX, scrollY, zoom: zoom.value };
    });
}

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
    editor?.destroy();
});

/**
 * A container dropped onto the canvas — from the sidebar, from a tab, from a block in a document
 * (ADR 0012). The gesture is the product's, so the modifier is too: **shift drops a reference**, a
 * badge naming the container, exactly as it does in a document.
 *
 * Both handlers are on the capture phase and stop the event when it is one of ours. Excalidraw has its
 * own drop handling — that is how an image file dropped on the canvas becomes a picture, which is
 * wanted — and letting a container drag reach it as well would be two handlers with one event.
 */
function onDragOver(event: DragEvent): void {
    if (!event.dataTransfer?.types.includes(CONTAINER_DRAG_TYPE) || !editable.value) {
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
    const created = convertToExcalidrawElements([skeleton as never]);
    editorApi.updateScene({
        elements: [...editorApi.getSceneElementsIncludingDeleted(), ...created],
        captureUpdate: CaptureUpdateAction.IMMEDIATELY
    });
    editorApi.setActiveTool({ type: "selection" });
    scene?.flush();
}
</script>

<template>
    <div class="note-drawing" @dragover.capture="onDragOver" @drop.capture="onDrop">
        <div v-if="failure" class="note-drawing-failure">
            <p>This drawing could not be opened.</p>
            <p class="note-drawing-detail">{{ failure }}</p>
        </div>
        <div v-else-if="loading" class="note-drawing-loading">Opening the canvas…</div>
        <div ref="host" class="note-drawing-canvas"></div>
    </div>
</template>
