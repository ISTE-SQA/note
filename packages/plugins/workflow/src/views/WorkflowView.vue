<script setup lang="ts">
import { configuredInstead, defaultLabel, layoutGraph, shapeOf, type NodeContext } from "@note/container-model";
import { Button } from "@note/ui/button";
import { Switch } from "@note/ui/switch";
import { Label } from "@note/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@note/ui/tabs";
import {
    CONTAINER_DRAG_TYPE,
    decodeContainerDrag,
    type AgentModel,
    type WorkflowCatalogue,
    type WorkflowContainerType,
    type WorkflowNode,
    type WorkflowNodeTemplate,
    type WorkflowPort,
    type WorkflowRun,
    type WorkflowRunPage
} from "@note/protocol";
import { Background } from "@vue-flow/background";
import { VueFlow, useVueFlow, type Connection, type Edge, type Node, type NodeDragEvent } from "@vue-flow/core";
import { Maximize, Play, Sparkles } from "@lucide/vue";
import type { ContainerContext } from "@note/plugin-api";
import type { ContainerPicking } from "@note/ui/schema-form";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import NodePicker from "../components/NodePicker.vue";
import NodeProperties from "../components/NodeProperties.vue";
import RunHistory from "../components/RunHistory.vue";
import SimulateTriggerDialog from "../components/SimulateTriggerDialog.vue";
import WorkflowEdgeWire from "../components/WorkflowEdgeWire.vue";
import WorkflowNodeCard from "../components/WorkflowNodeCard.vue";
import { elkLayout, type MeasuredNode } from "../lib/layout";
import { registerGraph } from "../lib/graphs";
import { useWorkflowGraph } from "../lib/useWorkflowGraph";
import "@vue-flow/core/dist/style.css";
import "../style.css";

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
 * **Quoted**, rather than opened: this workflow is inside somebody else's page (§5's `embed` mode).
 *
 * The type declares one component for every mode, on the argument that a second, smaller drawing of a
 * workflow would be a second thing to keep true. That is right about the *canvas* and was wrong about
 * everything around it: an embed got the editor entire — the Add/Step/Runs panel down the right of a
 * card three hundred pixels wide, the run history polling every few seconds, the trigger simulator,
 * Delete wired to the selection — inside a frame that is a paragraph in a document.
 *
 * The line is **what the graph says**, not what can be touched. Everything that reads it or drives it
 * stays: pan, zoom, Fit, the On switch, Run, Tidy, and dragging a box to somewhere it reads better.
 * Everything that would change what it *does* is only in the editor: the picker, a step's properties,
 * drawing and cutting wires, dropping a container in to make a node, Delete, and undo. A workflow
 * quoted in a page is a workflow, and rearranging one is not editing it — Tidy re-columns the whole
 * graph and changes nothing about what it will do.
 */
const quoted = props.ctx.mode !== "full";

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
/**
 * Whether this workflow's catalogue has come back — or failed to, which is also an answer.
 *
 * The canvas waits for it as well as for the document. Every box's ports, label and problems are
 * worked out *against the catalogue*, and before it arrives that list is empty: a trigger is "not
 * installed", an operation is "not on this instance", and a wire from `hits` is from "an output that
 * no longer exists". Mounted first, every card flashed those sentences in red for the length of one
 * request, on every open — and vue-flow was handed wires to handles the boxes had not drawn yet.
 */
const catalogueLoaded = ref(false);
const models = ref<AgentModel[]>([]);
/**
 * The instance's container types. Three readers: the guided create form, the icon on a container
 * node, and the planner — which checks a placement against the containment rules they carry.
 */
const containerTypes = ref<WorkflowContainerType[]>([]);
const runs = ref<WorkflowRun[]>([]);
const selectedRunId = ref<string>();
const selectedNodeId = ref<string>();
/**
 * The selected wire, and why there is one at all now.
 *
 * Clicking a wire used to **delete** it outright. That was defensible while a wire had no other
 * behaviour — there was nowhere else for the gesture to go — and it stopped being defensible the
 * moment a wire could be routed: reaching for a bend and taking the line out instead is destroying
 * work with the gesture people use to begin it. So a click selects, and Delete removes, which is what
 * the boxes do and what every canvas anybody has used does.
 */
const selectedEdgeId = ref<string>();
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

/**
 * Clicking a box on the canvas, which is the panel following the canvas rather than the reverse.
 *
 * It drops the run as well, and that is the correction: a replayed run paints every box with its
 * outcome — the green ring, the summary under the label — and picking a step out of one moved the
 * panel to `Step` while leaving the whole canvas dressed as the run. The properties then described
 * the step *as it is now* over a picture of what it did an hour ago, with no way to tell the two
 * apart and nothing on screen offering to stop.
 *
 * The strip already said so: `show` clears the run for every tab that is not `runs`, because leaving
 * a tab has to put the canvas back. Clicking a box leaves the `runs` tab exactly as clicking `Step`
 * does, so it does the same thing. Selecting a run and then a step is "what does this step do",
 * which is a question about the graph.
 */
function selectNode(nodeId: string): void {
    selectedNodeId.value = nodeId;
    selectedEdgeId.value = undefined;
    selectedRunId.value = undefined;
    panel.value = "step";
    focusCanvas();
}

const starting = ref(false);
const simulating = ref(false);
const root = ref<HTMLElement>();

const graph = useWorkflowGraph(props.ctx, containerId, templates, containerTypes);
const context = computed<NodeContext>(() => ({
    templates: templates.value,
    containerTypes: containerTypes.value
}));

const { onConnect, onNodesInitialized, project, fitView, findNode, setCenter, updateNodeInternals, vueFlowRef } =
    useVueFlow(`workflow-${containerId.value}`);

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
    const asked = containerId.value;
    try {
        const answer = await props.ctx.core.request<WorkflowCatalogue>(
            `/api/workflows/${encodeURIComponent(asked)}/catalogue`
        );
        templates.value = answer.templates;
        models.value = answer.models;
        containerTypes.value = answer.containerTypes;
    } catch (error) {
        props.ctx.log.warn("could not load the workflow catalogue", { error: describe(error) });
    } finally {
        // A failed catalogue still lets the canvas mount: its red lines are then the truth about what
        // this canvas can know, where waiting would be a blank pane for ever.
        if (containerId.value === asked) {
            catalogueLoaded.value = true;
        }
    }
}

async function loadRuns(): Promise<void> {
    // A quoted graph has no Runs tab to put them in, and this one polls.
    if (quoted) {
        return;
    }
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
        catalogueLoaded.value = false;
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

/**
 * Which input ports have a wire, per node.
 *
 * One pass over the edges rather than a filter per node: a card asks this about every one of its
 * inputs on every render, and a graph is re-rendered on every keystroke somewhere in the panel.
 */
const wiredByNode = computed(() => {
    const byNode = new Map<string, Set<string>>();
    for (const edge of graph.graph.value.edges) {
        const ports = byNode.get(edge.to) ?? new Set<string>();
        ports.add(edge.toPort);
        byNode.set(edge.to, ports);
    }
    return byNode;
});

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
                // A container node wears its **type's** icon — a folder looks like a folder, a
                // conversation like a conversation — which is what makes it recognisable as the thing
                // that was dragged in rather than as one more box with a cog on it.
                icon:
                    node.kind === "container"
                        ? (typeOf(node.config.containerType)?.icon ?? "box")
                        : (template?.icon ?? "square-function"),
                risk: shape.risk,
                // A wire, or a value in the node's own configuration — the same two answers
                // `resolveInputs` accepts, so the star on the card goes out exactly when the runner
                // would find something there.
                answered: answersOf(node, shape),
                fixed: fixedOn(node, shape),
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
        // Our own edge component rather than the library's bezier, so a wire can carry the bends
        // somebody has put in it. `WorkflowEdgeWire.vue` falls back to the same bezier when it has
        // none, which is most wires and must go on looking exactly as it did.
        type: "workflow",
        source: edge.from,
        sourceHandle: edge.fromPort,
        target: edge.to,
        targetHandle: edge.toPort,
        selected: edge.id === selectedEdgeId.value,
        animated: false,
        data: {
            ...(edge.waypoints && { waypoints: edge.waypoints }),
            // A control wire is drawn dashed, because it carries no value: what it means is "after
            // this", and a reader should be able to tell that from the line rather than from the port
            // names.
            control: isControlWire(edge.fromPort, edge.toPort),
            /*
             * The two things a wire may do to the document, handed to it rather than reached for.
             *
             * An edge component rendered in a slot has no route to `graph` — it is not a descendant
             * of this component in the way `provide` needs — and passing the binding itself would give
             * a presentational component the whole document. These two closures are the entire surface
             * it needs, which keeps "the canvas never writes, it asks the binding to" true one level
             * further down.
             */
            route: graph.route,
            select: selectEdge
        },
        class: isControlWire(edge.fromPort, edge.toPort) ? "workflow-edge-control" : "workflow-edge-data"
    }))
);

function answersOf(node: WorkflowNode, shape: { inputs: WorkflowPort[] }): Set<string> {
    const wired = wiredByNode.value.get(node.id);
    return new Set(
        shape.inputs.filter((port) => wired?.has(port.id) || configuredInstead(node, port.id)).map((port) => port.id)
    );
}

/**
 * The inputs answered by the node's own configuration and by no wire — the ones the card draws
 * without a dot (ADR 0054's "one answer per port", enforced by the shape of the box rather than by a
 * rule that fires afterwards).
 */
function fixedOn(node: WorkflowNode, shape: { inputs: WorkflowPort[] }): Set<string> {
    const wired = wiredByNode.value.get(node.id);
    return new Set(
        shape.inputs.filter((port) => !wired?.has(port.id) && configuredInstead(node, port.id)).map((port) => port.id)
    );
}

function selectEdge(edgeId: string): void {
    selectedEdgeId.value = edgeId;
    selectedNodeId.value = undefined;
    focusCanvas();
}

function isControlWire(fromPort: string, toPort: string): boolean {
    return fromPort === "done" || toPort === "after";
}

/** What the catalogue says about a container type, by name. */
function typeOf(type: unknown): WorkflowContainerType | undefined {
    return typeof type === "string" ? containerTypes.value.find((entry) => entry.type === type) : undefined;
}

/** The one line of configuration worth showing on the box itself. */
function detailOf(kind: string, config: Record<string, unknown>, template: WorkflowNodeTemplate | undefined): string {
    const str = (value: unknown): string => (typeof value === "string" ? value : "");
    switch (kind) {
        // The label of the node *is* the container's title, so the line under it is what kind of
        // thing it is — the same pair the sidebar draws.
        case "container":
            return typeOf(config.containerType)?.label ?? str(config.containerType);
        case "trigger":
            return template?.description ?? str(config.trigger);
        case "operate":
            return str(config.operation);
        case "analyze":
            return str(config.prompt);
        // The task, not the kind's description: what *this* box will do is the one line worth the
        // room, and every agent node would otherwise carry the same paragraph about agent nodes.
        case "agent":
            return str(config.task);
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

/**
 * Which tab the panel is *on*, as opposed to which one was last asked for.
 *
 * `step` with nothing selected is not a state the panel can be in — the content below already falls
 * back to the picker — so leaving the strip pointing at `Step` was the tab and the panel disagreeing:
 * clicking empty canvas cleared the selection, the picker came back, and the underline stayed on a tab
 * that was now disabled and could not be clicked off. Deriving it is what makes that impossible rather
 * than fixed in one place: every way of losing a selection — the pane, picking a wire, Delete, an undo
 * that takes the box away — puts the strip back, without each of them having to remember to.
 */
const shown = computed<Panel>(() => (panel.value === "step" && !selectedNode.value ? "add" : panel.value));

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
    if (quoted) {
        return;
    }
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

/**
 * Dropping a container onto the canvas (ADR 0056).
 *
 * The same gesture as dropping one into a document, and deliberately so: everything in the product
 * that can be picked up carries one flavour (`CONTAINER_DRAG_TYPE`), and what a drop *means* is
 * decided by where it lands. Here it means "this graph is about that container".
 *
 * `dragover` can only see the flavour — the payload is unreadable until the drop, by the browser's
 * rule — which is all this needs to decide it will take it. `link` is the effect because that is what
 * the node is: a reference to something that goes on living in the tree.
 */
function onCanvasDragOver(event: DragEvent): void {
    if (quoted || !graph.loaded.value || !event.dataTransfer?.types.includes(CONTAINER_DRAG_TYPE)) {
        return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "link";
}

function onCanvasDrop(event: DragEvent): void {
    const data = event.dataTransfer?.getData(CONTAINER_DRAG_TYPE);
    const drag = data ? decodeContainerDrag(data) : undefined;
    if (quoted || !graph.loaded.value || !drag?.containerId) {
        return;
    }
    event.preventDefault();
    // Where the pointer was, in graph coordinates, less half a card: a box that appears with its
    // top-left corner under the cursor reads as having landed somewhere other than where it was put.
    const box = vueFlowRef.value?.getBoundingClientRect();
    const at = box ? project({ x: event.clientX - box.left - 130, y: event.clientY - box.top - 40 }) : { x: 0, y: 0 };
    void addContainer(drag.containerId, at);
}

async function addContainer(containerId: string, at: { x: number; y: number }): Promise<void> {
    try {
        const dropped = await props.ctx.containers.get(containerId);
        /*
         * A link is a second name for something else — its title, its icon and its content are the
         * target's — so what somebody dropped is the thing it points at. A node naming the link would
         * be a node whose title is empty and whose type is `link`, which is not what the gesture
         * meant and is not something any step can use.
         */
        const container = dropped.linkTo
            ? await props.ctx.containers.get(dropped.linkTo).catch(() => dropped)
            : dropped;
        // Selected but not switched to, exactly as adding a step is: the highlight says which box
        // arrived, and whatever the panel was showing is left alone.
        selectedNodeId.value = graph.addContainer(
            { id: container.id, title: container.title, type: container.type },
            at
        );
        selectedEdgeId.value = undefined;
        void nextTick(() => updateNodeInternals());
    } catch (error) {
        props.ctx.log.warn("could not add the dropped container", { error: describe(error) });
        props.ctx.ui.toast("That could not be added", { kind: "error", description: describe(error) });
    }
}

/**
 * Showing a step somebody found with `Ctrl+F` (ADR 0059).
 *
 * Selected **and** centred, for the reason `add` gives about the same pair of moves: a canvas is
 * panned around and a step brought into view with nothing highlighted leaves a reader looking at
 * three boxes and guessing which one they were sent to. The offset and the zoom are `add`'s, so
 * arriving at a step by search and by adding one land the same way.
 */
onBeforeUnmount(
    registerGraph(props.ctx, {
        select(nodeId) {
            const node = graph.graph.value.nodes.find((entry) => entry.id === nodeId);
            if (!node) {
                return false;
            }
            selectedNodeId.value = nodeId;
            void nextTick(() => setCenter(node.x + 130, node.y + 90, { duration: 200, zoom: 1 }));
            return true;
        }
    })
);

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
        // In a page there is no Runs tab for the new row to appear in, so the only sign that the
        // button did anything has to be said out loud.
        if (quoted) {
            props.ctx.ui.toast("Started this workflow", { description: "Open it to watch the run." });
        }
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
 * What vue-flow has measured about each box, which is what the layout is actually asked about.
 *
 * A card's height is its port count, its problem lines and whether a run is being replayed on it; its
 * handle offsets are whatever the port rows came out at. Constants copied from the card component
 * agree with all of that until somebody changes a padding, and then the wires are laid out against a
 * shape that is not on screen. `handleBounds` is the library's own measurement of the same dots the
 * pointer aims at, so it cannot drift.
 *
 * A node the library has not sized yet is simply left out; `elkLayout` falls back to the card's
 * nominal size for those, which is the right answer for the one case it happens in — a layout asked
 * for in the same tick the graph arrived in.
 */
function measured(): Map<string, MeasuredNode> {
    const boxes = new Map<string, MeasuredNode>();
    for (const node of graph.graph.value.nodes) {
        const found = findNode(node.id);
        if (!found?.dimensions?.width) {
            continue;
        }
        const ports: MeasuredNode["ports"] = [];
        for (const [side, bounds] of [
            ["input", found.handleBounds?.target],
            ["output", found.handleBounds?.source]
        ] as const) {
            for (const handle of bounds ?? []) {
                if (handle.id) {
                    // The dot's centre, not its corner: ELK places a port by its top-left, and a
                    // handle is a 10px circle whose bounds start five pixels above where a wire lands.
                    ports.push({
                        id: handle.id,
                        x: handle.x + handle.width / 2,
                        y: handle.y + handle.height / 2,
                        side
                    });
                }
            }
        }
        boxes.set(node.id, {
            id: node.id,
            width: found.dimensions.width,
            height: found.dimensions.height,
            ports
        });
    }
    return boxes;
}

const arranging = ref(false);

/**
 * Tidy the boxes and the wires — one change to the document, so a second window sees the graph move
 * once.
 *
 * ### It is ELK, and `layoutGraph` is the parachute
 *
 * This used to be `container-model`'s `layoutGraph`, whose own header is candid about what it is not:
 * "not a graph-drawing library. No dummy nodes for edges that span several layers, no iteration to a
 * fixed point, no edge routing." Those three absences are precisely what somebody pressing this
 * button sees — a wire from the first column to the fifth drawn straight through the third, crossings
 * a second barycentre pass would have removed, and every wire a bezier regardless of what is in the
 * way. `layout.ts` explains the choice at length.
 *
 * `layoutGraph` stays, and stays the fallback: it is synchronous and cannot fail, so a canvas whose
 * ELK chunk did not load still tidies — worse, but it tidies. The failure is logged rather than
 * shown, because "the layout you asked for happened, slightly less well" is not a thing to interrupt
 * somebody with.
 *
 * ### The routes are part of the layout
 *
 * ELK's bend points become the edges' `waypoints`, in the same write. That is what makes the result
 * legible rather than merely tidy — and because a waypoint from ELK and a waypoint from a pointer are
 * the same field, the next thing somebody does is drag one of them.
 *
 * It is destructive of an arrangement somebody made by hand, which is why it is a button and not
 * something that happens on its own — and why the fit that follows shows the result rather than
 * leaving it off screen.
 */
async function arrange(): Promise<void> {
    if (arranging.value || graph.graph.value.nodes.length === 0) {
        return;
    }
    arranging.value = true;
    try {
        const laid = await elkLayout(graph.graph.value, measured());
        if (laid.positions.size === 0) {
            return;
        }
        /*
         * Every wire, not only the ones ELK bent.
         *
         * `elkLayout` reports bends and says nothing about an edge it decided needed none — so a wire
         * that had been routed by hand, or by a previous tidy of a different arrangement, kept those
         * bends while every box around it moved. Tidying is a statement about the whole picture, so
         * it rewrites the whole picture: an edge with no bends is written as having none.
         */
        const routes = new Map(
            graph.graph.value.edges.map((edge) => [edge.id, laid.routes.get(edge.id) ?? []] as const)
        );
        graph.arrange(laid.positions, routes);
    } catch (error) {
        props.ctx.log.warn("the graph could not be laid out with elk; falling back", { error: describe(error) });
        const positions = layoutGraph(graph.graph.value, context.value);
        if (positions.size === 0) {
            return;
        }
        // Every wire back to a plain curve: the fallback computes no routes, and keeping the ones ELK
        // left behind would bend them around boxes that have just moved somewhere else.
        graph.arrange(positions, new Map(graph.graph.value.edges.map((edge) => [edge.id, []])));
    } finally {
        arranging.value = false;
        void nextTick(() => {
            updateNodeInternals();
            void fitView({ padding: 0.25, maxZoom: 1 });
        });
    }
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
    // Every shortcut here writes to the graph — Delete removes the selection, Ctrl-Z moves the
    // document's history — and a quoted graph is a picture in somebody's page.
    if (quoted) {
        return;
    }
    const target = event.target as HTMLElement | null;
    // A field is a field for every shortcut here, not only for undo: Delete in a text box means
    // "delete a character", and a canvas that removed the selected step instead would be deleting
    // somebody's work while they edited its name.
    const typing = target?.closest("input, textarea, select, [contenteditable=true]") !== null;
    if (typing) {
        return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
        removeSelection(event);
        return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey) {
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
    // The graph may have grown a box back or lost the one whose properties are open — or lost the
    // wire that was selected, which would otherwise leave Delete pointed at an id that is not there.
    if (selectedNodeId.value && !graph.graph.value.nodes.some((node) => node.id === selectedNodeId.value)) {
        selectedNodeId.value = undefined;
        panel.value = "add";
    }
    if (selectedEdgeId.value && !graph.graph.value.edges.some((edge) => edge.id === selectedEdgeId.value)) {
        selectedEdgeId.value = undefined;
    }
    void nextTick(() => updateNodeInternals());
}

/**
 * Delete and Backspace, over the canvas.
 *
 * ### Why the library's own key handling is off
 *
 * vue-flow has a `deleteKeyCode`, and it is set to `null` — deliberately, and it stays that way. What
 * it does is remove the elements from **its own store**, which on this canvas is the picture and not
 * the graph: the document would be untouched, the next `readGraph` would put the box straight back,
 * and the box would reappear a tick after being deleted. Every change here goes through the binding,
 * and this is no exception.
 *
 * That left the key doing nothing at all, which is what it did until now. A canvas where the only way
 * to remove a step is to select it, look at the side panel, find the bin icon in the corner of the
 * properties tab and click that is a canvas that answers the commonest destructive gesture in any
 * editor with silence — and silence reads as a broken keyboard, not as a missing feature.
 *
 * ### Backspace as well as Delete
 *
 * Both, because which one is "delete" depends on the keyboard: a Mac laptop has no Delete key at all
 * and Backspace is what its owner will press. Neither is allowed through to the browser afterwards —
 * an unhandled Backspace on a page is *Back*, so the one gesture that failed to remove a node would
 * navigate away from the workflow instead.
 *
 * The wire goes first when both are selected, which cannot currently happen — selecting one clears
 * the other — but is the safe order if that ever changes: removing a node takes its wires with it,
 * and an edge id resolved afterwards would be an edge that no longer exists.
 */
function removeSelection(event: KeyboardEvent): void {
    const edgeId = selectedEdgeId.value;
    const nodeId = selectedNodeId.value;
    if (!edgeId && !nodeId) {
        return;
    }
    event.preventDefault();
    if (edgeId) {
        selectedEdgeId.value = undefined;
        graph.disconnect(edgeId);
    }
    if (nodeId) {
        selectedNodeId.value = undefined;
        panel.value = "add";
        graph.remove(nodeId);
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
        class="bg-background flex w-full outline-none"
        :class="quoted ? 'aspect-[16/10] max-h-[70vh] min-h-56' : 'h-full min-h-0'"
        tabindex="-1"
        :data-quoted="quoted ? '' : undefined"
        data-testid="workflow-view"
        :data-node-count="graph.graph.value.nodes.length"
        :data-edge-count="graph.graph.value.edges.length"
        @keydown="onKeydown"
    >
        <!-- The canvas, which is also a drop target: see `onCanvasDrop`. -->
        <div class="relative min-w-0 flex-1" @dragover="onCanvasDragOver" @drop="onCanvasDrop">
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
                v-if="graph.loaded.value && catalogueLoaded"
                :id="`workflow-${containerId}`"
                :nodes="nodes"
                :edges="edges"
                :nodes-draggable="true"
                :nodes-connectable="!quoted"
                :edges-updatable="!quoted"
                :elevate-edges-on-select="true"
                :delete-key-code="null"
                :min-zoom="0.2"
                :max-zoom="2"
                :is-valid-connection="isValidConnection"
                class="h-full w-full"
                @node-drag-stop="onNodeDragStop"
                @node-click="selectNode($event.node.id)"
                @pane-click="
                    selectedNodeId = undefined;
                    selectedEdgeId = undefined;
                    focusCanvas();
                "
                @edge-click="selectEdge($event.edge.id)"
            >
                <template #node-workflow="nodeProps">
                    <WorkflowNodeCard
                        v-bind="nodeProps"
                        :selected="nodeProps.id === selectedNodeId"
                        :icon="ctx.ui.icon"
                    />
                </template>

                <!--
                    Our own wire, so an edge can carry the bends somebody put in it. It falls back to
                    the library's bezier when there are none, which is what most wires are.
                -->
                <template #edge-workflow="edgeProps">
                    <WorkflowEdgeWire v-bind="edgeProps" :selected="edgeProps.id === selectedEdgeId" />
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
                <!--
                    A slightly bigger dot than the 1.2 it was, and the size is the smaller half of the
                    fix: the colour (`style.css`) is what made the grid invisible in both themes. At
                    1.2 a dot that is *just* visible at 100% disappears the moment somebody zooms out
                    to see a whole graph, which is exactly when a sense of how far they have panned is
                    worth having.
                -->
                <Background variant="dots" :gap="20" :size="1.6" color="var(--workflow-dot)" />
            </VueFlow>

            <!-- The toolbar sits over the canvas so the graph gets the whole pane. -->
            <div
                class="border-border bg-card/95 absolute top-2 left-2 flex items-center gap-3 rounded-lg border px-3 py-1.5 shadow-sm backdrop-blur"
            >
                <!--
                    Not drawn until the document has arrived. Before that the graph is the empty
                    placeholder, which is *off* — so a workflow that is on opened as Off and then slid
                    its switch across, on every open and every switch between workflows, which reads as
                    the canvas having just turned it on. A blank of the same size keeps the toolbar
                    from moving when the real one appears.
                -->
                <div v-if="graph.loaded.value" class="flex items-center gap-2">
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
                <div v-else class="flex items-center gap-2" aria-hidden="true">
                    <span class="bg-input/60 inline-block h-[1.15rem] w-8 rounded-full" />
                    <span class="invisible text-sm">Off</span>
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

                <!--
                    `sparkles` because ELK re-columns the graph and re-routes every wire, which is
                    nearer to what the assistant does elsewhere in the product than to what the Fit
                    button beside it does — and that is already this product's word for it
                    (`ChatBlurb`, the agent's own icon, the `agent` node's own glyph). A grid icon
                    would say "align to a grid", which is the wrong promise.

                    **The glyph carries that, and the colour does not.** It was drawn in the brand
                    blue on the argument that it is the one control here that decides something for
                    you, and the result was a bar of three buttons with one of them lit: on a
                    toolbar this small, colour reads as "this is the thing to press" rather than as
                    "this one is different", and the thing to press is Run. Grey, like its
                    neighbours.
                -->
                <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label="Tidy the layout"
                    data-tip="Tidy the layout"
                    data-tip-side="bottom"
                    data-testid="workflow-arrange"
                    :disabled="graph.graph.value.nodes.length === 0 || arranging"
                    @click="arrange"
                >
                    <Sparkles class="size-4" :class="arranging && 'animate-pulse'" />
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
        <!-- The panel is chrome: tabs, a catalogue of steps to drag out, and the app's own sentences
             about the one that is selected. What a person types into it is a field, and a field says
             `user-select: text` for itself (`@note/ui/base.css`). -->
        <aside v-if="!quoted" class="border-border flex w-80 shrink-0 select-none flex-col border-l">
            <!--
                The shell's tabs, not three buttons wearing an underline. They were hand-rolled here
                and nowhere else in the product, so they were the one tab strip with no roving focus,
                no arrow keys and no `role="tablist"` — and they did not look like the tabs a person
                had just used somewhere else. The panels below are rendered outside `TabsContent` on
                purpose: `runs` has to keep polling, and a `step` panel is keyed to the node so that
                selecting a different box rebuilds its form.
            -->
            <Tabs
                :model-value="shown"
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
                    v-if="shown === 'runs'"
                    :runs="runs"
                    :selected-id="selectedRunId"
                    @select="selectedRunId = $event"
                    @reload="loadRuns"
                />
                <NodeProperties
                    v-else-if="shown === 'step' && selectedNode"
                    :key="selectedNode.id"
                    :picking="picking"
                    :node="selectedNode"
                    :templates="templates"
                    :models="models"
                    :icon="ctx.ui.icon"
                    :pick-icon="ctx.ui.pickIcon"
                    :container-types="containerTypes"
                    :wired-inputs="wiredInputs"
                    :problems="graph.problemsByNode.value.get(selectedNode.id) ?? []"
                    @configure="graph.configure(selectedNode.id, $event)"
                    @rename="graph.rename(selectedNode.id, $event)"
                    @open="ctx.ui.open($event, { exact: true })"
                    @remove="
                        graph.remove(selectedNode.id);
                        selectedNodeId = undefined;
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
