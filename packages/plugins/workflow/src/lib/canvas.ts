import { configuredInstead, defaultLabel, shapeOf, type NodeContext } from "@note/container-model";
import type {
    WorkflowContainerType,
    WorkflowEdge,
    WorkflowGraph,
    WorkflowNode,
    WorkflowNodeTemplate,
    WorkflowPort,
    WorkflowRun,
    WorkflowWaypoint
} from "@note/protocol";
import type { Edge, Node } from "@vue-flow/core";

/**
 * The graph as vue-flow wants it (Note.md §8.2, ADR 0037).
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

/**
 * Which input ports have a wire, per node.
 *
 * One pass over the edges rather than a filter per node: a card asks this about every one of its
 * inputs on every render, and a graph is re-rendered on every keystroke somewhere in the panel.
 */
export function wiredByNode(graph: WorkflowGraph): Map<string, Set<string>> {
    const byNode = new Map<string, Set<string>>();
    for (const edge of graph.edges) {
        const ports = byNode.get(edge.to) ?? new Set<string>();
        ports.add(edge.toPort);
        byNode.set(edge.to, ports);
    }
    return byNode;
}

/** A wire that carries no value: what it means is "after this", and it is drawn dashed. */
export function isControlWire(fromPort: string, toPort: string): boolean {
    return fromPort === "done" || toPort === "after";
}

/** What the catalogue says about a container type, by name. */
export function typeOf(
    type: unknown,
    containerTypes: readonly WorkflowContainerType[] = []
): WorkflowContainerType | undefined {
    return typeof type === "string" ? containerTypes.find((entry) => entry.type === type) : undefined;
}

/** The one line of configuration worth showing on the box itself. */
export function detailOf(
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
export function templateOf(
    node: WorkflowNode,
    templates: readonly WorkflowNodeTemplate[]
): WorkflowNodeTemplate | undefined {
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
export function flowNodes(graph: WorkflowGraph, context: NodeContext, extras: NodeExtras = {}): Node[] {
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
        } satisfies Node;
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
export function flowEdges(graph: WorkflowGraph, extras: EdgeExtras = {}): Edge[] {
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
            // No `satisfies Edge`: the library's *input* edge type does not name `selected`, while
            // its store reads one off what it is handed — which is how the editor's selected wire is
            // drawn elevated. Typed by the signature instead, so the field survives.
        } as Edge;
    });
}
