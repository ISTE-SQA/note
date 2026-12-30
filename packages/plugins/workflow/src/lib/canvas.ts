import { configuredInstead, defaultLabel, shapeOf, type NodeContext } from "@note/container-model";
import type {
    Risk,
    WorkflowContainerType,
    WorkflowEdge,
    WorkflowGraph,
    WorkflowNode,
    WorkflowNodeKind,
    WorkflowNodeState,
    WorkflowNodeTemplate,
    WorkflowPort,
    WorkflowRun,
    WorkflowWaypoint
} from "@note/protocol";
import type { Edge, Node } from "@xyflow/vue";

/**
 * The graph as vue-flow wants it (ADR 0037).
 *
 * This is the projection of a `workflow@1` document onto the library's `nodes`/`edges` props, and it
 * lives here because there are now **two** canvases: the editor (`WorkflowView.vue`) and the one the
 * render service photographs (`WorkflowExport.vue`). A picture of a pipeline that laid its boxes out
 * from a second copy of this arithmetic would be a picture of a slightly different pipeline — a
 * differently-worded label, a star on a port the editor does not star — and the difference would show
 * up in a PDF somebody sent, which is the worst place to find it.
 *
 * It is deliberately **not reactive**: plain functions of a snapshot plus what only the canvas can
 * know (the run being replayed, the selected wire, what a drag may write). Each caller wraps them in
 * its own `computed`, so the dependencies are the caller's refs and nothing here has to care which of
 * them exist in an export.
 */

/** What a card and a wire need to know about the instance, beyond the graph itself. */
export type { NodeContext };

/** What a card draws (`WorkflowNodeCard.vue`), as {@link flowNodes} works it out. */
export type StepData = {
    kind: WorkflowNodeKind;
    label: string;
    detail: string;
    icon: string;
    risk?: Risk;
    /**
     * The input ports that have an answer — a wire, or a value in the node's own configuration.
     * Only the required ones are drawn differently for it; see the star on the card.
     */
    answered?: Set<string>;
    /**
     * The input ports answered by the node's **own configuration**, with no wire on them.
     *
     * These get **no handle**. A dot invites a wire, and a wire into a port that is already
     * answered here is a second answer to a question that has one — which is the thing the canvas
     * then has to resolve behind somebody's back (`connect` used to clear the value the wire
     * superseded). Take the dot away and the situation cannot arise: a value set in the panel and
     * a value on a wire become alternatives you choose between, in one place, rather than two
     * answers with a precedence rule nobody can see.
     *
     * The **row stays**, greyed. It is what tells a reader that the input exists and is dealt
     * with — the alternative is a port that silently vanishes, which is the same confusion the
     * other way round.
     */
    fixed?: Set<string>;
    inputs: WorkflowPort[];
    outputs: WorkflowPort[];
    problems: string[];
    /** Set while a run is being shown on the canvas. */
    outcome?: { state: WorkflowNodeState; summary: string };
};

/** What a wire draws and may do (`WorkflowEdgeWire.vue`), as {@link flowEdges} works it out. */
export type WireData = {
    waypoints?: WorkflowWaypoint[];
    control?: boolean;
    /** Written on release. Supplied by the canvas so the wire never touches the document. */
    route?: (edgeId: string, waypoints: WorkflowWaypoint[]) => void;
    /** Clicking the wire selects it; the canvas decides what selection means. */
    select?: (edgeId: string) => void;
};

/** A step as vue-flow holds it. */
export type StepNode = Node<StepData, "workflow">;

/** A wire as vue-flow holds it. */
export type WireEdge = Edge<WireData, "workflow">;

/**
 * Which input ports have a wire, per node.
 *
 * One pass over the edges rather than a filter per node: a card asks this about every one of its
 * inputs on every render, and a graph is re-rendered on every keystroke somewhere in the panel.
 */
function wiredByNode(graph: WorkflowGraph): Map<string, Set<string>> {
    const byNode = new Map<string, Set<string>>();
    for (const edge of graph.edges) {
        const ports = byNode.get(edge.to) ?? new Set<string>();
        ports.add(edge.toPort);
        byNode.set(edge.to, ports);
    }
    return byNode;
}

/** A wire that carries no value: what it means is "after this", and it is drawn dashed. */
function isControlWire(fromPort: string, toPort: string): boolean {
    return fromPort === "done" || toPort === "after";
}

/** What the catalogue says about a container type, by name. */
function typeOf(
    type: unknown,
    containerTypes: readonly WorkflowContainerType[] = []
): WorkflowContainerType | undefined {
    return typeof type === "string" ? containerTypes.find((entry) => entry.type === type) : undefined;
}

/** The one line of configuration worth showing on the box itself. */
function detailOf(
    kind: string,
    config: Record<string, unknown>,
    template: WorkflowNodeTemplate | undefined,
    containerTypes: readonly WorkflowContainerType[] = []
): string {
    const str = (value: unknown): string => (typeof value === "string" ? value : "");
    switch (kind) {
        // The label of the node *is* the container's title, so the line under it is what kind of
        // thing it is — the same pair the sidebar draws.
        case "container":
            return typeOf(config.containerType, containerTypes)?.label ?? str(config.containerType);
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

/** The template a node came from, which is what carries its icon and its one-line description. */
function templateOf(node: WorkflowNode, templates: readonly WorkflowNodeTemplate[]): WorkflowNodeTemplate | undefined {
    return templates.find((entry) =>
        node.kind === "operate"
            ? entry.id === `operate:${String(node.config.operation ?? "")}`
            : node.kind === "trigger"
              ? entry.id === `trigger:${String(node.config.trigger ?? "")}`
              : entry.kind === node.kind
    );
}

/** The inputs with an answer — a wire, or a value in the node's own configuration. */
function answersOf(node: WorkflowNode, shape: { inputs: WorkflowPort[] }, wired: Set<string> | undefined): Set<string> {
    return new Set(
        shape.inputs.filter((port) => wired?.has(port.id) || configuredInstead(node, port.id)).map((port) => port.id)
    );
}

/**
 * The inputs answered by the node's own configuration and by no wire — the ones the card draws
 * without a dot (ADR 0037's "one answer per port", enforced by the shape of the box rather than by a
 * rule that fires afterwards).
 */
function fixedOn(node: WorkflowNode, shape: { inputs: WorkflowPort[] }, wired: Set<string> | undefined): Set<string> {
    return new Set(
        shape.inputs.filter((port) => !wired?.has(port.id) && configuredInstead(node, port.id)).map((port) => port.id)
    );
}

/** What the canvas knows and the document does not. Both are absent in an export. */
export interface NodeExtras {
    /** The run being replayed on the boxes, if one is. */
    run?: WorkflowRun;
    /** Problems by node id, for the red line under a box. */
    problems?: Map<string, string[]>;
}

/**
 * The graph's nodes as vue-flow draws them: each with its shape, template, wired ports and, when a
 * run is shown, how that node fared in it.
 */
export function flowNodes(graph: WorkflowGraph, context: NodeContext, extras: NodeExtras = {}): StepNode[] {
    const wired = wiredByNode(graph);
    return graph.nodes.map((node) => {
        const shape = shapeOf(node, context);
        const template = templateOf(node, context.templates);
        const outcome = extras.run?.nodes.find((entry) => entry.nodeId === node.id);
        const ports = wired.get(node.id);
        return {
            id: node.id,
            type: "workflow",
            position: { x: node.x, y: node.y },
            data: {
                kind: node.kind,
                label: node.label || defaultLabel(node, context),
                detail: detailOf(node.kind, node.config, template, context.containerTypes),
                // A container node wears its **type's** icon — a folder looks like a folder, a
                // conversation like a conversation — which is what makes it recognisable as the thing
                // that was dragged in rather than as one more box with a cog on it.
                icon:
                    node.kind === "container"
                        ? (typeOf(node.config.containerType, context.containerTypes)?.icon ?? "box")
                        : (template?.icon ?? "square-function"),
                risk: shape.risk,
                // A wire, or a value in the node's own configuration — the same two answers
                // `resolveInputs` accepts, so the star on the card goes out exactly when the runner
                // would find something there.
                answered: answersOf(node, shape, ports),
                fixed: fixedOn(node, shape, ports),
                inputs: shape.inputs,
                outputs: shape.outputs,
                problems: extras.problems?.get(node.id) ?? [],
                ...(outcome && { outcome: { state: outcome.state, summary: outcome.summary } })
            }
        } satisfies StepNode;
    });
}

/**
 * The projection's nodes, with what vue-flow itself knows about the ones already on the canvas.
 *
 * A node handed to the library **replaces** the one it had, and two things it worked out live on that
 * object: the measured size, without which it forgets where the box's handles are until the next
 * measurement — every wire blinking on every keystroke in the panel — and whether a selection
 * rectangle caught it, without which moving five boxes together lets go of them after the first drag.
 *
 * Nothing else is carried. A position always comes from the document, so an undo or a second window's
 * move is what is drawn.
 */
export function keepCanvasState(nodes: readonly StepNode[], held: (id: string) => StepNode | undefined): StepNode[] {
    return nodes.map((node) => {
        const { measured, selected } = held(node.id) ?? {};
        return { ...node, ...(measured && { measured }), ...(selected && { selected }) };
    });
}

/**
 * The two things a wire may do to the document, and which one is selected.
 *
 * Handed to the edge rather than reached for: an edge component rendered in a slot has no route to
 * the graph binding, and passing the binding itself would give a presentational component the whole
 * document. An export passes neither, which is exactly what makes its wires unroutable.
 */
export interface EdgeExtras {
    selectedId?: string;
    route?(edgeId: string, waypoints: WorkflowWaypoint[]): void;
    select?(edgeId: string): void;
}

/** The graph's wires as vue-flow draws them, drawn by `WorkflowEdgeWire.vue` with their bends. */
export function flowEdges(graph: WorkflowGraph, extras: EdgeExtras = {}): WireEdge[] {
    return graph.edges.map((edge: WorkflowEdge) => {
        const control = isControlWire(edge.fromPort, edge.toPort);
        return {
            id: edge.id,
            // Our own edge component rather than the library's bezier, so a wire can carry the bends
            // somebody has put in it. `WorkflowEdgeWire.vue` falls back to the same bezier when it has
            // none, which is most wires and must go on looking exactly as it did.
            type: "workflow",
            source: edge.from,
            sourceHandle: edge.fromPort,
            target: edge.to,
            targetHandle: edge.toPort,
            selected: edge.id === extras.selectedId,
            animated: false,
            data: {
                ...(edge.waypoints && { waypoints: edge.waypoints }),
                // A control wire is drawn dashed, because it carries no value: what it means is "after
                // this", and a reader should be able to tell that from the line rather than from the
                // port names.
                control,
                route: extras.route,
                select: extras.select
            },
            class: control ? "workflow-edge-control" : "workflow-edge-data"
        } satisfies WireEdge;
    });
}
