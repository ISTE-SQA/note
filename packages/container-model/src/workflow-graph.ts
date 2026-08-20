import type { WorkflowEdge, WorkflowGraph, WorkflowNode, WorkflowPort } from "@note/protocol";
import { portsConnect } from "@note/protocol";
import { checkExpression } from "./workflow-expressions.js";
import { defaultLabel, shapeOf, type NodeContext, type NodeShape } from "./workflow-nodes.js";

/**
 * Reading a graph well enough to run it, or to say why it cannot be (ADR 0037).
 *
 * The same code answers both questions, and that is the point: what the canvas underlines in red is
 * what the runner would have refused, so nobody discovers at three in the morning that the editor was
 * being generous. `plan()` is called by the editor on every change and by the runner on every run.
 *
 * **A problem is per node, not per graph.** A workflow with one misconfigured step should say which
 * step, and — for anything that is not a cycle — should still be runnable in the parts that do not
 * depend on it. So `problems` is a list to draw, and only `fatal` stops a run.
 */

export interface GraphProblem {
    /** The node it is about, or the edge's `to` node for a wiring problem. */
    nodeId: string;
    edgeId?: string;
    message: string;
    /**
     * Whether the graph can run at all with this present. A cycle is fatal — there is no order to run
     * in. A node with an unconfigured prompt is not: it fails when it is reached, and the arms of a
     * branch that never fires should not stop the arm that does.
     */
    fatal: boolean;
}

export interface PlannedNode {
    node: WorkflowNode;
    shape: NodeShape;
    label: string;
    /** Incoming edges by the input port they land on, in graph order. */
    incoming: Map<string, WorkflowEdge[]>;
}

export interface Plan {
    /** Node ids in the order the runner walks them. Empty when the graph has a cycle. */
    order: string[];
    nodes: Map<string, PlannedNode>;
    problems: GraphProblem[];
    /** The trigger nodes, which are where a run can start. */
    triggers: WorkflowNode[];
    fatal: boolean;
}

const portOf = (ports: WorkflowPort[], id: string): WorkflowPort | undefined => ports.find((port) => port.id === id);

export function plan(graph: WorkflowGraph, ctx: NodeContext): Plan {
    const problems: GraphProblem[] = [];
    const nodes = new Map<string, PlannedNode>();

    for (const node of graph.nodes) {
        const shape = shapeOf(node, ctx);
        nodes.set(node.id, {
            node,
            shape,
            label: node.label && node.label.length > 0 ? node.label : defaultLabel(node, ctx),
            incoming: new Map()
        });
        if (shape.problem) {
            problems.push({ nodeId: node.id, message: shape.problem, fatal: false });
        }
        const expressionProblem = expressionProblemOf(node);
        if (expressionProblem) {
            problems.push({ nodeId: node.id, message: expressionProblem, fatal: false });
        }
    }

    for (const edge of graph.edges) {
        const from = nodes.get(edge.from);
        const to = nodes.get(edge.to);
        if (!from || !to) {
            continue;
        }
        const source = portOf(from.shape.outputs, edge.fromPort);
        const target = portOf(to.shape.inputs, edge.toPort);
        if (!source || !target) {
            // A wire to a port that has stopped existing: the operation was re-chosen, or the analyze
            // schema lost a field. Not fatal — the wire is ignored and the node it fed reports the
            // input it is missing, which is the more useful of the two complaints.
            problems.push({
                nodeId: edge.to,
                edgeId: edge.id,
                message: !source
                    ? `${from.label} no longer has an output called ${edge.fromPort}.`
                    : `${to.label} no longer has an input called ${edge.toPort}.`,
                fatal: false
            });
            continue;
        }
        if (!portsConnect(source.type, target.type)) {
            problems.push({
                nodeId: edge.to,
                edgeId: edge.id,
                message: `${source.label} carries ${source.type}, and ${target.label} takes ${target.type}.`,
                fatal: false
            });
            continue;
        }
        const landing = to.incoming.get(edge.toPort) ?? [];
        landing.push(edge);
        to.incoming.set(edge.toPort, landing);
    }

    for (const planned of nodes.values()) {
        for (const port of planned.shape.inputs) {
            if (port.required && !planned.incoming.has(port.id) && !configuredInstead(planned.node, port.id)) {
                problems.push({
                    nodeId: planned.node.id,
                    message: `${planned.label} needs ${port.label}, and nothing is wired to it.`,
                    fatal: false
                });
            }
        }
    }

    const order = topological(graph, nodes, problems);
    const triggers = graph.nodes.filter((node) => node.kind === "trigger");
    if (triggers.length === 0 && graph.nodes.length > 0) {
        problems.push({
            nodeId: graph.nodes[0]!.id,
            message: "Nothing starts this workflow. Add a trigger.",
            fatal: true
        });
    }

    return { order, nodes, problems, triggers, fatal: problems.some((problem) => problem.fatal) };
}

/**
 * Whether an unwired required input is answered by the node's own configuration instead.
 *
 * An `operate` node bound to `create_container` needs a `parentId`, and the ordinary way to give it
 * one is to pick the folder in the properties panel rather than to wire it from somewhere. Both are
 * real, so "required" is a question about the *value*, not about the wire — and this is what keeps
 * the canvas from underlining every properly configured node in red.
 */
export function configuredInstead(node: WorkflowNode, portId: string): boolean {
    const bound = node.config.bindings;
    if (bound !== null && typeof bound === "object" && !Array.isArray(bound)) {
        const value = (bound as Record<string, unknown>)[portId];
        if (value !== undefined && value !== null && value !== "") {
            return true;
        }
    }
    return false;
}

function expressionProblemOf(node: WorkflowNode): string | undefined {
    if (node.kind === "transform") {
        return typeof node.config.expression === "string" ? checkExpression(node.config.expression) : undefined;
    }
    if (node.kind === "branch") {
        return typeof node.config.condition === "string" ? checkExpression(node.config.condition) : undefined;
    }
    return undefined;
}

/**
 * Kahn's algorithm, and the cycle report is the reason it is written out rather than done with a
 * depth-first walk: what is left over when nothing has an in-degree of zero *is* the cycle, and
 * naming those nodes is the difference between "this graph has a loop" and a red ring drawn round the
 * three boxes that are in it.
 */
function topological(graph: WorkflowGraph, nodes: Map<string, PlannedNode>, problems: GraphProblem[]): string[] {
    const inDegree = new Map<string, number>();
    const outgoing = new Map<string, string[]>();
    for (const id of nodes.keys()) {
        inDegree.set(id, 0);
        outgoing.set(id, []);
    }
    const seen = new Set<string>();
    for (const edge of graph.edges) {
        if (edge.from === edge.to && nodes.has(edge.from)) {
            problems.push({
                nodeId: edge.from,
                edgeId: edge.id,
                message: `${nodes.get(edge.from)!.label} is wired to itself.`,
                fatal: true
            });
            continue;
        }
        if (!nodes.has(edge.from) || !nodes.has(edge.to)) {
            continue;
        }
        // Two wires between the same pair count once: the order is about nodes, and counting the
        // second would leave a node permanently one short of being ready.
        const pair = `${edge.from} ${edge.to}`;
        if (seen.has(pair)) {
            continue;
        }
        seen.add(pair);
        outgoing.get(edge.from)!.push(edge.to);
        inDegree.set(edge.to, inDegree.get(edge.to)! + 1);
    }

    const ready = [...inDegree.entries()].filter(([, degree]) => degree === 0).map(([id]) => id);
    const order: string[] = [];
    while (ready.length > 0) {
        const id = ready.shift()!;
        order.push(id);
        for (const next of outgoing.get(id)!) {
            const degree = inDegree.get(next)! - 1;
            inDegree.set(next, degree);
            if (degree === 0) {
                ready.push(next);
            }
        }
    }

    if (order.length !== nodes.size) {
        for (const [id, degree] of inDegree) {
            if (degree > 0) {
                problems.push({
                    nodeId: id,
                    message: `${nodes.get(id)!.label} is part of a loop; a workflow has to have an end.`,
                    fatal: true
                });
            }
        }
        return [];
    }
    return order;
}
