<script setup lang="ts">
import type { NodeContext } from "@note/container-model";
import type { WorkflowCatalogue, WorkflowContainerType, WorkflowNodeTemplate } from "@note/protocol";
import { getRectOfNodes, useVueFlow, VueFlow, type Edge, type Node } from "@vue-flow/core";
import type { ContainerContext } from "@note/plugin-api";
import { computed, nextTick, ref, watch } from "vue";
import WorkflowEdgeWire from "../components/WorkflowEdgeWire.vue";
import WorkflowNodeCard from "../components/WorkflowNodeCard.vue";
import { flowEdges, flowNodes } from "../lib/canvas";
import { useWorkflowGraph } from "../lib/useWorkflowGraph";
import "@vue-flow/core/dist/style.css";
import "../style.css";

/**
 * The printable projection of a workflow (§5.2, ADR 0114) — the pipeline as a picture.
 *
 * A workflow had **no** `toExportable`, so every export of one failed with "the container type
 * `workflow` cannot be exported": the menu offered a PDF and a picture, because a type that declares
 * no formats offers what the render service can make of any projection, and there was no projection
 * to make them of. A graph is the one kind of container whose export is *obviously* a picture — its
 * text projection already exists and is what the agent and the index read (`server/containers/text.ts`)
 * — so what was missing is this file and not a format.
 *
 * ### It is the canvas, not a second drawing of it
 *
 * The boxes are `WorkflowNodeCard` and the wires are `WorkflowEdgeWire`, mapped by the same
 * `lib/canvas.ts` the editor maps with. A diagram drawn from a private copy of that arithmetic would
 * disagree with the screen in small ways — a different default label, a star on a port the editor
 * leaves plain — and it would disagree inside a PDF somebody had already sent.
 *
 * What is dropped is the chrome, which is what an export projection is *for*: no toolbar, no side
 * panel, no run history, no dot grid, and nothing that can be dragged, wired or selected. The dots in
 * particular are a sense-of-place cue for panning, and there is no panning in a photograph.
 *
 * ### The page is the graph's own rectangle
 *
 * `data-export-page="fit"` means the render service cuts the page to this element (`ExportView.vue`,
 * `renderer.ts`), so the size below *is* the size of the PDF and of the PNG. It is measured rather
 * than guessed: `onNodesInitialized` is the library saying every box has been laid out, which is the
 * first moment the graph's bounds are a fact, and the viewport is then translated by hand so the
 * top-left of the graph lands on the padding. `fitView` would have been the wrong tool — it fits a
 * graph into a viewport somebody chose, and here the graph chooses the viewport.
 *
 * A wide pipeline is scaled down rather than cropped or paginated: a spine of thirty steps printed at
 * 1:1 is a page no reader will open, and a workflow cut in half at page one is not a picture of it.
 */

const props = defineProps<{ ctx: ContainerContext }>();

const containerId = computed(() => props.ctx.containerId);

/** Around the graph, in canvas units. Enough that a box's shadow is not against the page edge. */
const padding = 32;
/**
 * The longest edge the picture may have, in CSS pixels.
 *
 * Chromium's own screenshot ceiling is far higher, and that is not what this is for: at some width a
 * graph stops being readable on a page whatever the device does, and a 4000px picture of it is the
 * last one worth making. Beyond that the whole drawing is scaled, so the shape is kept and the type
 * gets smaller — the same trade a person makes with the zoom before pressing Fit.
 */
const maxEdge = 4000;

/**
 * The size before anything has been measured, which nothing is photographed at.
 *
 * vue-flow needs a box with a size to lay out in at all — its pane is `100%` of this element — and
 * every number that matters is replaced in `frame()` a tick later. It is a viewport-ish rectangle
 * rather than something huge because the library measures its own container to place the pane.
 */
const size = ref({ width: 1200, height: 800 });

const templates = ref<WorkflowNodeTemplate[]>([]);
const containerTypes = ref<WorkflowContainerType[]>([]);
const catalogueLoaded = ref(false);
const ready = ref(false);
const empty = ref(false);
const failure = ref<string>();

const graph = useWorkflowGraph(props.ctx, containerId, templates, containerTypes);
const context = computed<NodeContext>(() => ({
    templates: templates.value,
    containerTypes: containerTypes.value
}));

const { getNodes, onNodesInitialized, setViewport, updateNodeInternals } = useVueFlow(
    `workflow-export-${containerId.value}`
);

/**
 * No run and no problems.
 *
 * A run's outcome is a ring round a box and a summary in place of the description — a picture of one
 * *replay* rather than of the workflow, and which replay would be an argument nobody asked this
 * export to have. The planner's red lines go for the same reason in reverse: they are the canvas
 * telling the person editing it what will fail, and they belong on the canvas rather than in a file
 * that outlives them.
 */
const nodes = computed<Node[]>(() => flowNodes(graph.graph.value, context.value));
const edges = computed<Edge[]>(() => flowEdges(graph.graph.value));

/**
 * The catalogue, which is not optional here.
 *
 * A card's ports, its label and its one line of detail are all worked out against it, so a canvas
 * mounted before it arrives draws boxes with no handles — and vue-flow resolves an edge against its
 * endpoints' handle bounds *once*, when the edge enters its store, and silently drops it otherwise.
 * In the editor that is a graph that fills in a moment later; in an export it is a photograph of a
 * pipeline with no wires in it.
 */
async function loadCatalogue(): Promise<void> {
    try {
        const answer = await props.ctx.core.request<WorkflowCatalogue>(
            `/api/workflows/${encodeURIComponent(containerId.value)}/catalogue`
        );
        templates.value = answer.templates;
        containerTypes.value = answer.containerTypes;
    } catch (error) {
        // Drawn anyway: a graph whose steps cannot be named is still a graph, and waiting would spend
        // the render service's readiness timeout to produce nothing at all.
        props.ctx.log.warn("could not load the workflow catalogue for an export", { error: describe(error) });
    } finally {
        catalogueLoaded.value = true;
    }
}

/** Cuts the page to the graph, once the boxes have been laid out. */
async function frame(): Promise<void> {
    const rect = getRectOfNodes(getNodes.value);
    if (rect.width <= 0 || rect.height <= 0) {
        empty.value = true;
        ready.value = true;
        return;
    }
    const zoom = Math.min(1, maxEdge / (rect.width + 2 * padding), maxEdge / (rect.height + 2 * padding));
    size.value = {
        width: Math.ceil((rect.width + 2 * padding) * zoom),
        height: Math.ceil((rect.height + 2 * padding) * zoom)
    };
    // The element first, the transform second: the pane is sized from its container, and a viewport
    // set against the estimate above is a graph translated by the difference.
    await nextTick();
    // `zoom * (padding - rect.x)`, because the transform scales after it translates: the point
    // (rect.x, rect.y) has to land `padding` canvas units inside the top-left corner.
    setViewport({ x: zoom * (padding - rect.x), y: zoom * (padding - rect.y), zoom });
    // One more tick so the wires have been re-drawn under the new transform before the attribute goes
    // up. The render service screenshots the frame it finds the moment it appears.
    await nextTick();
    ready.value = true;
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

void loadCatalogue();

onNodesInitialized(() => {
    void frame().catch((error: unknown) => {
        failure.value = describe(error);
        ready.value = true;
    });
});

watch([() => graph.loaded.value, () => graph.graph.value.nodes.length], ([loaded, count]) => {
    if (loaded && count === 0) {
        // Nothing will ever be initialised, so `onNodesInitialized` will never fire and the render
        // would spend its whole timeout waiting for a canvas with nothing on it.
        empty.value = true;
        ready.value = true;
        return;
    }
    if (loaded) {
        void nextTick(() => updateNodeInternals());
    }
});

watch(
    () => graph.status.value,
    (status) => {
        if (status === "forbidden") {
            // Ready with a sentence rather than never ready: an export that reports nothing fails on
            // the readiness timeout, which says less about what happened than this does.
            failure.value = "This workflow could not be read.";
            ready.value = true;
        }
    }
);
</script>

<template>
    <div
        class="bg-background relative"
        :data-export-ready="ready ? 'true' : 'false'"
        data-export-page="fit"
        data-testid="workflow-export"
        :data-node-count="graph.graph.value.nodes.length"
        :data-edge-count="graph.graph.value.edges.length"
        :style="{ width: `${size.width}px`, height: `${size.height}px` }"
    >
        <p v-if="failure" class="text-muted-foreground p-4 text-[0.9rem]">{{ failure }}</p>
        <p v-else-if="empty" class="text-muted-foreground p-4 text-[0.9rem]">Nothing has been built here yet.</p>
        <!--
            Everything a pointer could do to a canvas is off, and not because there is no pointer: the
            library reads these flags when it decides what to render — grips on a wire, a drag layer
            over a box — and a photograph should not contain the affordances of an editor.
        -->
        <VueFlow
            v-else-if="graph.loaded.value && catalogueLoaded"
            :id="`workflow-export-${containerId}`"
            :nodes="nodes"
            :edges="edges"
            :nodes-draggable="false"
            :nodes-connectable="false"
            :edges-updatable="false"
            :elements-selectable="false"
            :pan-on-drag="false"
            :pan-on-scroll="false"
            :zoom-on-scroll="false"
            :zoom-on-pinch="false"
            :zoom-on-double-click="false"
            :fit-view-on-init="false"
            :delete-key-code="null"
            :auto-connect="false"
            :apply-default="false"
            :min-zoom="0.05"
            :max-zoom="1"
            class="h-full w-full"
        >
            <template #node-workflow="nodeProps">
                <WorkflowNodeCard v-bind="nodeProps" :icon="ctx.ui.icon" />
            </template>
            <template #edge-workflow="edgeProps">
                <WorkflowEdgeWire v-bind="edgeProps" />
            </template>
        </VueFlow>
    </div>
</template>
