<script setup lang="ts">
import { defaultLabel, layoutGraph, shapeOf, type NodeContext } from "@note/container-model";
import { Button } from "@note/ui/button";
import { Switch } from "@note/ui/switch";
import { Label } from "@note/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@note/ui/tabs";
import type { AgentModel, WorkflowCatalogue, WorkflowNodeTemplate, WorkflowRun, WorkflowRunPage } from "@note/protocol";
import { Background } from "@vue-flow/background";
import { VueFlow, useVueFlow, type Connection, type Edge, type Node, type NodeDragEvent } from "@vue-flow/core";
import { LayoutGrid, Maximize, Play } from "@lucide/vue";
import type { ContainerContext } from "@note/plugin-api";
import type { ContainerPicking } from "@note/ui/schema-form";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import NodePicker from "./NodePicker.vue";
import NodeProperties from "./NodeProperties.vue";
import RunHistory from "./RunHistory.vue";
import SimulateTriggerDialog from "./SimulateTriggerDialog.vue";
import WorkflowNodeCard from "./WorkflowNodeCard.vue";
import { useWorkflowGraph } from "./useWorkflowGraph";
import "@vue-flow/core/dist/style.css";
import "./style.css";

/**
 * The workflow canvas (Note.md §8.2, ADR 0037, ADR 0052).
 *
 * A **plugin's** view of a **platform** type. The runner behind it is the platform's and has to be —
 * it calls the operation registry as the person who owns the graph, which is the user's whole ACL,
 * and §2.4 says no plugin service may ever hold that. A frontend is not the runner: it acts as the
 * signed-in user, over routes this plugin's manifest names, and every one of them is checked by the
 * same guard it was checked by when this file was in the shell.
 *
 * ### There is no save button
 *
 * The graph is a CRDT. Dragging a box, drawing a wire and typing a prompt are all mutations of the
 * document, shipped by the shell's socket — so a second window follows along, and closing the tab
 * loses nothing. The only thing this component fetches is what it *cannot* derive: the node
 * catalogue, and the run history.
 *
 * ### The canvas is not the source of truth
 *
 * vue-flow is handed nodes and edges computed from the graph, and its own changes are turned straight
 * back into document mutations rather than kept in its store. One direction of flow, so a local edit
 * and a remote one arrive on screen by the same path and cannot disagree. The one exception is a drag
 * in progress: positions are written on drag *end*, because writing them per frame would put a
 * hundred updates into the log for one gesture.
 *
 * **`apply-default="false"` is what makes that true rather than aspirational.** With it left on, the
 * library adds a connected edge to its own store as well, so a wire appears on screen whether or not
 * the write to the document succeeded — and the failure surfaces as a graph that is missing a wire
 * after a reload, a long way from the thing that caused it.
 */

const props = defineProps<{ ctx: ContainerContext }>();

const containerId = computed(() => props.ctx.containerId);

/**
 * The shell's container picker, as a generated form and a simulated payload need it
 * (`@note/ui/schema-form`). Built from `ctx` here rather than imported, which is the whole difference
 * between a component in the shell and the same component in a shadow root.
 */
const picking: ContainerPicking = {
    pick: (options) => props.ctx.ui.pickContainer(options),
    title: async (id) => (await props.ctx.containers.get(id).catch(() => undefined))?.title
};

const templates = ref<WorkflowNodeTemplate[]>([]);
const models = ref<AgentModel[]>([]);
const runs = ref<WorkflowRun[]>([]);
const selectedRunId = ref<string>();
const selectedNodeId = ref<string>();
/**
 * Which of the three the side panel is showing.
 *
 * Three rather than two, and that is a correction rather than a preference: with the picker and the
 * properties sharing one tab, adding a step selected it, the panel became its properties, and there
 * was **no way back to the picker** except clicking empty canvas — which nothing on screen said. A
 * person adding a second step had to guess.
 *
 * So `add` stays put when a step is added (adding three in a row is one gesture each) and clicking a
 * box on the canvas moves to `step`.
 */
type Panel = "add" | "step" | "runs";
const panel = ref<Panel>("add");

/**
 * Switching tabs by hand, which is not the same as the panel changing.
 *
 * Both selections are **drawn on the canvas** — a selected step has a ring, a selected run replays its
 * outcomes onto every box — so leaving a tab has to put the canvas back. Before this there was no way
 * to stop looking at a run at all: the only way out was to find its row again and click it a second
 * time, which nothing said and nobody guessed, so a canvas kept showing an hour-old run while its
 * owner wondered why the boxes were ringed.
 *
 * A *programmatic* move is left alone on purpose: adding a step selects the new box while the picker
 * stays open, and clicking a box opens its properties. Those are the panel following the canvas; this
 * is the canvas following the panel.
 */
function show(next: Panel): void {
    if (next !== "runs") {
        selectedRunId.value = undefined;
    }
    if (next === "add") {
        selectedNodeId.value = undefined;
    }
    panel.value = next;
}

const starting = ref(false);
const simulating = ref(false);
const root = ref<HTMLElement>();

const graph = useWorkflowGraph(props.ctx, containerId, templates);
const context = computed<NodeContext>(() => ({ templates: templates.value }));

const { onConnect, onNodesInitialized, project, fitView, setCenter, updateNodeInternals, vueFlowRef } = useVueFlow(
    `workflow-${containerId.value}`
);

watch(
    () => graph.graph.value.nodes.length,
    (count) => {
        if (count > 0) {
            void nextTick(() => {
                /*
                 * Re-measure when the graph changes size, and this is not belt-and-braces.
                 *
                 * On a reload the whole graph arrives at once: nodes and edges in the same tick. The
                 * library resolves an edge against its endpoints' **handle bounds**, which do not
                 * exist until the nodes have been laid out — so every edge in a freshly loaded graph
                 * was silently dropped, and a workflow that had been wired up came back with its
                 * boxes and none of its wires. It looked exactly like a persistence bug, and the
                 * graph was on the server the whole time.
                 */
                updateNodeInternals();
            });
        }
    },
    { immediate: true }
);

/**
 * Frames the graph once, when it first arrives.
 *
 * Not `fit-view-on-init`: the graph is a CRDT that loads over the socket a moment after the component
 * mounts, so the init fit runs against an empty canvas and does nothing. `maxZoom` matters too — a
 * fit of two nodes into a wide pane otherwise zooms *in*, and a canvas that opens at 200% reads as a
 * rendering fault rather than as a fit.
 *
 * And **not on the tick the nodes arrive on** either, which is where this used to be. A fit is
 * computed from the boxes' measured sizes, and a box that has been rendered has not necessarily been
 * measured: on that tick every node is still nought by nought, the bounds come out as a cluster of
 * points, and the fit clamps to `maxZoom` and does nothing. It went unnoticed because it is invisible
 * on a small graph — a canvas that opens unframed at 1:1 from the origin looks exactly like a fitted
 * one until the graph is wider than the pane, and then the last node is simply not on screen.
 * `onNodesInitialized` is the library saying every box now has a size, which is the first moment the
 * question can be answered.
 */
const framed = ref(false);
onNodesInitialized(() => {
    if (!framed.value) {
        framed.value = true;
        fitView({ padding: 0.25, maxZoom: 1 });
    }
});

// --- what the server has to tell us ---------------------------------------------------------------

async function loadCatalogue(): Promise<void> {
    try {
        const answer = await props.ctx.core.request<WorkflowCatalogue>(
            `/api/workflows/${encodeURIComponent(containerId.value)}/catalogue`
        );
        templates.value = answer.templates;
        models.value = answer.models;
    } catch (error) {
        props.ctx.log.warn("could not load the workflow catalogue", { error: describe(error) });
    }
}

async function loadRuns(): Promise<void> {
    try {
        const answer = await props.ctx.core.request<WorkflowRunPage>(
            `/api/workflows/${encodeURIComponent(containerId.value)}/runs?limit=20`
        );
        runs.value = answer.runs;
    } catch (error) {
        props.ctx.log.warn("could not load the workflow's runs", { error: describe(error) });
    }
}

watch(
    containerId,
    () => {
        selectedNodeId.value = undefined;
        selectedRunId.value = undefined;
        framed.value = false;
        void loadCatalogue();
        void loadRuns();
    },
    { immediate: true }
);

/**
 * Polling, and only while a run is unfinished.
 *
 * A run is background work with no socket of its own — the `agent` channel carries a *chat's* turn,
 * and a workflow has no chat. A channel for this is the right answer eventually; a five-second poll
 * that stops the moment nothing is running is the honest small version, and it costs nothing on a
 * canvas nobody has run.
 */
const poll = window.setInterval(() => {
    if (runs.value.some((run) => run.state === "running" || run.state === "awaiting")) {
        void loadRuns();
    }
}, 5000);
onBeforeUnmount(() => window.clearInterval(poll));

// --- the canvas -----------------------------------------------------------------------------------

const shownRun = computed(() => runs.value.find((run) => run.id === selectedRunId.value));

const nodes = computed<Node[]>(() =>
    graph.graph.value.nodes.map((node) => {
        const shape = shapeOf(node, context.value);
        const template = templates.value.find((entry) =>
            node.kind === "operate"
                ? entry.id === `operate:${String(node.config.operation ?? "")}`
                : node.kind === "trigger"
                  ? entry.id === `trigger:${String(node.config.trigger ?? "")}`
                  : entry.kind === node.kind
        );
        const outcome = shownRun.value?.nodes.find((entry) => entry.nodeId === node.id);
        return {
            id: node.id,
            type: "workflow",
            position: { x: node.x, y: node.y },
            data: {
                kind: node.kind,
                label: node.label || defaultLabel(node, context.value),
                detail: detailOf(node.kind, node.config, template),
                icon: template?.icon ?? "square-function",
                risk: shape.risk,
                inputs: shape.inputs,
                outputs: shape.outputs,
                problems: graph.problemsByNode.value.get(node.id) ?? [],
                ...(outcome && { outcome: { state: outcome.state, summary: outcome.summary } })
            }
        } satisfies Node;
    })
);

const edges = computed<Edge[]>(() =>
    graph.graph.value.edges.map((edge) => ({
        id: edge.id,
        source: edge.from,
        sourceHandle: edge.fromPort,
        target: edge.to,
        targetHandle: edge.toPort,
        // A control wire is drawn dashed, because it carries no value: what it means is "after this",
        // and a reader should be able to tell that from the line rather than from the port names.
        animated: false,
        class: isControlWire(edge.fromPort, edge.toPort) ? "workflow-edge-control" : "workflow-edge-data"
    }))
);

function isControlWire(fromPort: string, toPort: string): boolean {
    return fromPort === "done" || toPort === "after";
}

/** The one line of configuration worth showing on the box itself. */
function detailOf(kind: string, config: Record<string, unknown>, template: WorkflowNodeTemplate | undefined): string {
    const str = (value: unknown): string => (typeof value === "string" ? value : "");
    switch (kind) {
        case "trigger":
            return template?.description ?? str(config.trigger);
        case "operate":
            return str(config.operation);
        case "analyze":
            return str(config.prompt);
        case "transform":
            return str(config.expression);
        case "branch":
            return str(config.condition);
        case "ask":
            return str(config.question);
        default:
            return template?.description ?? "";
    }
}

const selectedNode = computed(() => graph.graph.value.nodes.find((node) => node.id === selectedNodeId.value));

const wiredInputs = computed(
    () => new Set(graph.graph.value.edges.filter((edge) => edge.to === selectedNodeId.value).map((edge) => edge.toPort))
);

/**
 * Whether the wire being dragged may land here — asked by vue-flow **while the pointer is moving**,
 * so a wrong one never attaches in the first place.
 *
 * That is the difference between refusing and complaining. The first version let the connection be
 * made and then showed a toast saying it could not be; the wire vanished, a message appeared
 * somewhere else on screen, and the gesture read as a bug. Refusing at the handle is what the typing
 * in ADR 0037 is *for*: the editor will not draw a wire the runner would ignore.
 */
function isValidConnection(connection: Connection): boolean {
    if (!connection.source || !connection.target || !connection.sourceHandle || !connection.targetHandle) {
        return false;
    }
    return graph.canConnect(
        { node: connection.source, port: connection.sourceHandle },
        { node: connection.target, port: connection.targetHandle }
    );
}

onConnect((connection: Connection) => {
    if (!connection.source || !connection.target || !connection.sourceHandle || !connection.targetHandle) {
        return;
    }
    // `graph.connect` re-checks rather than trusting the canvas: the same predicate, asked by the
    // thing that actually writes to the document.
    graph.connect({
        from: connection.source,
        fromPort: connection.sourceHandle,
        to: connection.target,
        toPort: connection.targetHandle
    });
});

/**
 * One drag is one change, however many boxes were in it.
 *
 * `arrange` rather than a loop of `move` for the reason it exists — a second window watching the
 * boxes walk to their places one at a time — and now for a second one: a loop would leave a
 * multi-box drag as several steps on the undo stack, so taking it back would need as many Ctrl-Zs as
 * there were boxes.
 */
function onNodeDragStop(event: NodeDragEvent): void {
    graph.arrange(new Map(event.nodes.map((node) => [node.id, { x: node.position.x, y: node.position.y }])));
}

/**
 * Where a newly picked step lands.
 *
 * **To the right of the last thing you touched**, which is the direction the graph reads. The first
 * version dropped every node in the middle of the viewport with a small stagger, and two of them
 * landed on top of each other the moment the canvas was zoomed in — a picture of a workflow with one
 * box hidden behind another is worse than no picture.
 *
 * "The last thing you touched" is the selected node, or the rightmost one, or the middle of an empty
 * canvas. If something is already there, it moves down until it is not: a person adding three steps
 * from one node gets a column, which is wrong-ish and legible, rather than a stack, which is neither.
 */
function placementFor(): { at: { x: number; y: number }; anchor?: { x: number; y: number } } {
    const existing = graph.graph.value.nodes;
    if (existing.length === 0) {
        const box = vueFlowRef.value?.getBoundingClientRect();
        return { at: box ? project({ x: box.width / 2 - 130, y: box.height / 3 }) : { x: 0, y: 0 } };
    }
    const anchor =
        existing.find((node) => node.id === selectedNodeId.value) ??
        existing.reduce((rightmost, node) => (node.x > rightmost.x ? node : rightmost));

    const width = 260;
    const height = 180;
    const x = anchor.x + width + 60;
    let y = anchor.y;
    while (existing.some((node) => Math.abs(node.x - x) < width && Math.abs(node.y - y) < height)) {
        y += height + 20;
    }
    return { at: { x, y }, anchor: { x: anchor.x, y: anchor.y } };
}

function add(template: WorkflowNodeTemplate): void {
    const { at, anchor } = placementFor();
    // Selected but *not* switched to: the new box is highlighted so it is obvious which one arrived,
    // and the picker stays open so the next step is one click away.
    selectedNodeId.value = graph.addFromTemplate(template, at);
    /*
     * Centred **between** the step it came from and the step that arrived, rather than on the new one.
     * A step added past the right edge is a click that appeared to do nothing; centring on it instead
     * pushes whatever it was added from off the *left* edge, and in a narrow pane — the side panel
     * takes 320px of it — that is every previous step. The midpoint keeps the pair in view, which is
     * the pair somebody is about to wire together.
     */
    const focus = anchor ? { x: (anchor.x + at.x) / 2, y: (anchor.y + at.y) / 2 } : at;
    void nextTick(() => setCenter(focus.x + 130, focus.y + 90, { duration: 200, zoom: 1 }));
}

/**
 * Pressing Run.
 *
 * A graph whose only door is *Run by hand* runs. Anything else **asks first**, because "run this
 * workflow that starts when mail arrives" is not a request anybody can answer without knowing which
 * mail — the run would enter at the trigger with an empty payload, read nothing, and skip every step
 * after it while reporting that it had finished. See `SimulateTriggerDialog.vue`.
 */
function press(): void {
    const triggers = graph.plan.value.triggers;
    if (triggers.length === 1 && triggers[0]!.config.trigger === "manual") {
        void start({});
        return;
    }
    simulating.value = true;
}

async function start(body: { nodeId?: string; payload?: Record<string, unknown> }): Promise<void> {
    starting.value = true;
    try {
        await props.ctx.core.request(`/api/workflows/${encodeURIComponent(containerId.value)}/runs`, {
            method: "POST",
            body
        });
        simulating.value = false;
        show("runs");
        // A run is queued, not finished, so the first read is a moment later and the poll takes over.
        window.setTimeout(() => void loadRuns(), 400);
        void loadRuns();
    } catch (error) {
        props.ctx.log.warn("could not start the workflow", { error: describe(error) });
        props.ctx.ui.toast("That could not be started", { kind: "error", description: describe(error) });
    } finally {
        starting.value = false;
    }
}

/**
 * Tidy the boxes — one change to the document, so a second window sees the graph move once.
 *
 * The arithmetic is `layoutGraph` in `container-model`, beside the planner and tested without a
 * browser: "nothing overlaps" and "every wire points right" are claims about numbers, and a canvas is
 * the one place they cannot honestly be checked.
 *
 * It is destructive of an arrangement somebody made by hand, which is why it is a button and not
 * something that happens on its own — and why the fit that follows shows the result rather than
 * leaving it off screen.
 */
function arrange(): void {
    const positions = layoutGraph(graph.graph.value, context.value);
    if (positions.size === 0) {
        return;
    }
    graph.arrange(positions);
    void nextTick(() => {
        updateNodeInternals();
        fitView({ padding: 0.25, maxZoom: 1 });
    });
}

/**
 * Ctrl-Z and Ctrl-Y over the canvas.
 *
 * Bound here rather than in the shell's global keymap because it is *this* canvas's history: two
 * workflows can be open in two panes, and the one that takes back a change has to be the one being
 * looked at. Focus is what says which — the root is focusable and takes focus when the canvas is
 * clicked, so the shortcut follows the pointer the way it does in every other application.
 *
 * A field is left alone. The side panel is full of inputs, and while somebody is typing a prompt
 * Ctrl-Z means "take back what I just typed", which the browser already does — undoing the whole
 * step instead would be the editor deciding it knew better.
 */
function onKeydown(event: KeyboardEvent): void {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) {
        return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea, select, [contenteditable=true]")) {
        return;
    }
    const key = event.key.toLowerCase();
    const undoing = key === "z" && !event.shiftKey;
    const redoing = key === "y" || (key === "z" && event.shiftKey);
    if (!undoing && !redoing) {
        return;
    }
    // Consumed either way, even with nothing left to take back: letting an unhandled Ctrl-Z through
    // to the browser on a canvas is how a page ends up undoing something in a field nobody is
    // looking at.
    event.preventDefault();
    const moved = undoing ? graph.undo() : graph.redo();
    if (!moved) {
        return;
    }
    // The graph may have grown a box back or lost the one whose properties are open.
    if (selectedNodeId.value && !graph.graph.value.nodes.some((node) => node.id === selectedNodeId.value)) {
        selectedNodeId.value = undefined;
        panel.value = "add";
    }
    void nextTick(() => updateNodeInternals());
}

/** So the shortcut has somewhere to arrive. See {@link onKeydown}. */
function focusCanvas(): void {
    root.value?.focus({ preventScroll: true });
}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : "Something went wrong.";
}

const fatal = computed(() => graph.plan.value.problems.filter((problem) => problem.fatal));
</script>

<template>
    <!--
        The counts are on the element because they are the two questions a failure asks first: does
        the *model* have this wire, and did the canvas draw it? Without them the two are
        indistinguishable from the outside, and a rendering bug reads as a persistence bug.
    -->
    <div
        ref="root"
        class="bg-background flex h-full min-h-0 w-full outline-none"
        tabindex="-1"
        data-testid="workflow-view"
        :data-node-count="graph.graph.value.nodes.length"
        :data-edge-count="graph.graph.value.edges.length"
        @keydown="onKeydown"
    >
        <!-- The canvas. -->
        <div class="relative min-w-0 flex-1">
            <!--
                Mounted only once the graph has arrived.
                
                vue-flow resolves an edge against its endpoints' measured handle bounds at the moment
                the edge enters its store, and drops it — silently, permanently, nothing re-tries — if
                they are not there yet. A workflow's graph is a CRDT that lands a moment after this
                component does, so a canvas mounted first received its nodes and edges together in one
                flush and kept only the nodes: every saved workflow came back with its boxes and none
                of its wires, while the graph sat on the server the whole time. Waiting is what makes
                the initial props a complete graph, which is the case the library is built for.
            -->
            <VueFlow
                v-if="graph.loaded.value"
                :id="`workflow-${containerId}`"
                :nodes="nodes"
                :edges="edges"
                :nodes-draggable="true"
                :elevate-edges-on-select="true"
                :delete-key-code="null"
                :min-zoom="0.2"
                :max-zoom="2"
                :is-valid-connection="isValidConnection"
                class="h-full w-full"
                @node-drag-stop="onNodeDragStop"
                @node-click="
                    selectedNodeId = $event.node.id;
                    panel = 'step';
                    focusCanvas();
                "
                @pane-click="
                    selectedNodeId = undefined;
                    focusCanvas();
                "
                @edge-click="graph.disconnect($event.edge.id)"
            >
                <template #node-workflow="nodeProps">
                    <WorkflowNodeCard
                        v-bind="nodeProps"
                        :selected="nodeProps.id === selectedNodeId"
                        :icon="ctx.ui.icon"
                    />
                </template>

                <!--
                    The dot grid, drawn *inside* the flow so it is subject to the viewport transform.

                    It used to be a CSS gradient on `.vue-flow`, which is the outer container and not
                    the pane the transform is applied to — so the dots stayed nailed to the screen
                    while the graph moved over them, and panning felt like dragging a picture across a
                    fixed grid rather than moving over a surface. A background that does not move with
                    what is on it is worse than no background: it removes the only cue that says how
                    far you have gone and how far in you are.
                -->
                <Background variant="dots" :gap="20" :size="1.2" color="var(--workflow-dot)" />
            </VueFlow>

            <!-- The toolbar sits over the canvas so the graph gets the whole pane. -->
            <div
                class="border-border bg-card/95 absolute top-2 left-2 flex items-center gap-3 rounded-lg border px-3 py-1.5 shadow-sm backdrop-blur"
            >
                <div class="flex items-center gap-2">
                    <Switch
                        id="workflow-enabled"
                        :model-value="graph.graph.value.enabled"
                        aria-label="Turn this workflow on"
                        data-testid="workflow-enabled"
                        :disabled="fatal.length > 0"
                        @update:model-value="graph.setEnabled($event)"
                    />
                    <Label for="workflow-enabled" class="text-sm">
                        {{ graph.graph.value.enabled ? "On" : "Off" }}
                    </Label>
                </div>

                <span class="bg-border h-4 w-px" />

                <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    :disabled="starting || fatal.length > 0"
                    data-testid="workflow-run"
                    @click="press"
                >
                    <Play class="size-4" />
                    Run
                </Button>

                <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label="Tidy the layout"
                    data-tip="Tidy the layout"
                    data-tip-side="bottom"
                    data-testid="workflow-arrange"
                    :disabled="graph.graph.value.nodes.length === 0"
                    @click="arrange"
                >
                    <LayoutGrid class="size-4" />
                </Button>

                <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label="Fit the graph in the pane"
                    data-tip="Fit the graph in the pane"
                    data-tip-side="bottom"
                    data-testid="workflow-fit"
                    @click="fitView({ padding: 0.25, maxZoom: 1 })"
                >
                    <Maximize class="size-4" />
                </Button>
            </div>

            <!--
                A fatal problem is the only thing that stops a run outright, so it is said once, over
                the canvas, rather than only on the box it belongs to.
            -->
            <div
                v-if="fatal.length > 0"
                class="border-destructive/50 bg-card/95 text-destructive absolute bottom-2 left-2 max-w-md rounded-lg border px-3 py-2 text-xs shadow-sm backdrop-blur"
                data-testid="workflow-fatal"
            >
                <p v-for="problem in fatal" :key="problem.nodeId + problem.message">{{ problem.message }}</p>
            </div>

            <p
                v-if="graph.status.value === 'forbidden'"
                class="text-muted-foreground absolute inset-0 flex items-center justify-center text-sm"
            >
                You cannot open this workflow.
            </p>
        </div>

        <!-- The side panel: what can be added, what is selected, and what has happened. -->
        <aside class="border-border flex w-80 shrink-0 flex-col border-l">
            <!--
                The shell's tabs, not three buttons wearing an underline. They were hand-rolled here
                and nowhere else in the product, so they were the one tab strip with no roving focus,
                no arrow keys and no `role="tablist"` — and they did not look like the tabs a person
                had just used somewhere else. The panels below are rendered outside `TabsContent` on
                purpose: `runs` has to keep polling, and a `step` panel is keyed to the node so that
                selecting a different box rebuilds its form.
            -->
            <Tabs
                :model-value="panel"
                class="shrink-0 gap-0 p-2 pb-0"
                @update:model-value="show($event as 'add' | 'step' | 'runs')"
            >
                <TabsList class="w-full">
                    <TabsTrigger value="add" data-testid="workflow-tab-add">Add</TabsTrigger>
                    <TabsTrigger value="step" :disabled="!selectedNode" data-testid="workflow-tab-step">
                        Step
                    </TabsTrigger>
                    <TabsTrigger value="runs" data-testid="workflow-tab-runs">Runs</TabsTrigger>
                </TabsList>
            </Tabs>

            <div class="mt-2 min-h-0 flex-1">
                <RunHistory
                    v-if="panel === 'runs'"
                    :runs="runs"
                    :selected-id="selectedRunId"
                    @select="selectedRunId = $event"
                    @reload="loadRuns"
                />
                <NodeProperties
                    v-else-if="panel === 'step' && selectedNode"
                    :key="selectedNode.id"
                    :picking="picking"
                    :node="selectedNode"
                    :templates="templates"
                    :models="models"
                    :wired-inputs="wiredInputs"
                    :problems="graph.problemsByNode.value.get(selectedNode.id) ?? []"
                    @configure="graph.configure(selectedNode.id, $event)"
                    @rename="graph.rename(selectedNode.id, $event)"
                    @remove="
                        graph.remove(selectedNode.id);
                        selectedNodeId = undefined;
                        panel = 'add';
                    "
                />
                <NodePicker v-else :templates="templates" :icon="ctx.ui.icon" @add="add" />
            </div>
        </aside>

        <SimulateTriggerDialog
            v-model:open="simulating"
            :picking="picking"
            :triggers="graph.plan.value.triggers"
            :templates="templates"
            :edges="graph.graph.value.edges"
            :starting="starting"
            @run="start($event)"
        />
    </div>
</template>
