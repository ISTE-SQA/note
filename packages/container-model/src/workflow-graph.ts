import type { WorkflowContainerType, WorkflowEdge, WorkflowGraph, WorkflowNode, WorkflowPort } from "@note/protocol";
import { portsConnect } from "@note/protocol";
import { placementAllowed } from "./containment.js";
import { checkExpression, membersIn, namesIn } from "./workflow-expressions.js";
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

/**
 * The graph read for running: each node's shape and incoming wires, the order to walk them in, and
 * every problem the canvas draws — the same answer for the editor and the runner.
 */
export function plan(graph: WorkflowGraph, ctx: NodeContext): Plan {
    const problems: GraphProblem[] = [];
    const nodes = planNodes(graph, ctx, problems);
    wireEdges(graph, nodes, problems);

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

    for (const planned of nodes.values()) {
        for (const message of placementProblems(planned, nodes, ctx)) {
            problems.push({ nodeId: planned.node.id, message, fatal: false });
        }
        for (const message of reachProblems(planned, nodes)) {
            problems.push({ nodeId: planned.node.id, message, fatal: false });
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

/** Every node with its shape and label, and the problems a node has on its own. */
function planNodes(graph: WorkflowGraph, ctx: NodeContext, problems: GraphProblem[]): Map<string, PlannedNode> {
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
        const expressionProblem = expressionProblemOf(node, shape);
        if (expressionProblem) {
            problems.push({ nodeId: node.id, message: expressionProblem, fatal: false });
        }
    }
    return nodes;
}

/**
 * Lands each wire on the input it feeds (`incoming`), in graph order — or, for one whose ports are
 * gone or do not connect, reports it on the node it feeds and leaves it out.
 */
function wireEdges(graph: WorkflowGraph, nodes: Map<string, PlannedNode>, problems: GraphProblem[]): void {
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

// --- what the canvas can know before it runs ------------------------------------------------------

/**
 * Placements a graph is wrong about **before anything runs** (ADR 0037).
 *
 * The tree has rules about what may live inside what (Note.md §2.3), the server checks them on every
 * create and every move, and until now a workflow could only discover them by failing: the run got as
 * far as the step, `assertCreatableIn` refused it, and somebody read "A Calendar event cannot be put
 * inside a Document" in a run history at seven the next morning.
 *
 * Two things had to become true for the check to move forward in time. The type list has to reach the
 * canvas, which it now does (the catalogue ships `creatableIn` and `contains`); and the *parent* has
 * to be knowable without running anything, which is what a container node on the canvas is — it names
 * a container, so its type is a fact about the picture. Wire a folder into a create step and both
 * halves of the rule are answerable; wire a trigger's output into it instead and neither is, and the
 * check quietly does not apply. "In some cases" is the honest description and the useful one: the
 * cases it covers are the ones somebody draws by hand.
 *
 * Everything here is non-fatal. The graph *can* run — this step will fail when it is reached, and the
 * arms of a branch that never fires should not stop the arm that does.
 */
function placementProblems(planned: PlannedNode, nodes: Map<string, PlannedNode>, ctx: NodeContext): string[] {
    const types = ctx.containerTypes;
    // No listing is not an empty listing. See `NodeContext.containerTypes`.
    if (!types || types.length === 0 || planned.node.kind !== "operate") {
        return [];
    }
    const operation = str(planned.node.config.operation);
    /** "a Page", "an Event" — the sentence is read by a person, so the article has to be right. */
    const label = (type: string): string => {
        const name = types.find((entry) => entry.type === type)?.label ?? type;
        return `${"aeiouAEIOU".includes(name.charAt(0)) ? "an" : "a"} ${name}`;
    };
    const describe = (type: string): WorkflowContainerType | undefined => types.find((entry) => entry.type === type);
    /** Whether a container of type `child` may be placed in one of type `parent`. */
    const fits = (child: string, parent: string): boolean =>
        placementAllowed({ type: child, describes: describe(child) }, { type: parent, describes: describe(parent) });

    if (operation === "create_container") {
        const bindings = bindingsOf(planned.node);
        const child = str(bindings.type);
        if (child === "") {
            return [];
        }
        if (!describe(child)) {
            // The type list is everything this instance knows about, so an unknown name here is a
            // typo or an uninstalled plugin — and either way the step cannot succeed.
            return [`There is no container type called ${child} on this instance.`];
        }
        const parent = wiredContainerType(planned, nodes, "parentId");
        if (parent === undefined || !describe(parent)) {
            return [];
        }
        return fits(child, parent) ? [] : [`${sentenceCase(label(child))} cannot be created in ${label(parent)}.`];
    }

    if (operation === "move_container") {
        const child = wiredContainerType(planned, nodes, "containerId");
        const parent = wiredContainerType(planned, nodes, "targetId");
        if (child === undefined || parent === undefined || !describe(child) || !describe(parent)) {
            return [];
        }
        return fits(child, parent) ? [] : [`${sentenceCase(label(child))} cannot be moved into ${label(parent)}.`];
    }

    return [];
}

/**
 * The container type on the other end of an input port, when the picture says what it is.
 *
 * Only a `container` node answers: everything else on this canvas carries an id whose type is decided
 * at run time. Several wires into one port is the find-or-create shape (`then` and `else` landing on
 * the same input), so the answer is only known when they *agree* — which they do when somebody has
 * dropped the same kind of folder on both arms, and they do not when one arm is a search result.
 */
function wiredContainerType(planned: PlannedNode, nodes: Map<string, PlannedNode>, portId: string): string | undefined {
    const wires = planned.incoming.get(portId) ?? [];
    if (wires.length === 0) {
        return undefined;
    }
    let answer: string | undefined;
    for (const wire of wires) {
        const source = nodes.get(wire.from)?.node;
        if (source?.kind !== "container") {
            return undefined;
        }
        const type = str(source.config.containerType);
        if (type === "" || (answer !== undefined && answer !== type)) {
            return undefined;
        }
        answer = type;
    }
    return answer;
}

const sentenceCase = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

const str = (value: unknown): string => (typeof value === "string" ? value : "");

function bindingsOf(node: WorkflowNode): Record<string, unknown> {
    const value = node.config.bindings;
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

function expressionProblemOf(node: WorkflowNode, shape: NodeShape): string | undefined {
    const source =
        node.kind === "transform" ? node.config.expression : node.kind === "branch" ? node.config.condition : undefined;
    if (typeof source !== "string") {
        return undefined;
    }
    return checkExpression(source) ?? decidesNothing(node.kind, source, shape);
}

/**
 * An expression that parses and cannot mean what it says.
 *
 * Two shapes, and both were produced by a model building a graph on 2026-08-21 — the second one *in
 * answer to* the message about the first, which is why the wording of these matters as much as the
 * check does (ADR 0057).
 *
 * **A name the step has not got.** The scope a `branch` or a `transform` runs in is exactly its
 * inputs, so a free name outside that set is knowable here. Nothing errors at run time: an unknown
 * name is `null`, `truthy(null)` is false, and `condition: "urgent"` is a branch that never fires.
 * The run history shows a step that said "no", which is not a complaint anybody can act on.
 *
 * **A condition that reads nothing at all.** Told that `urgent` was not a name it had, the model
 * quoted it — a string literal, which parses, is constant, and is always true. So the branch went
 * from never firing to always firing and the graph still looked finished. A condition that does not
 * read an input is a decision that has already been made.
 *
 * Both are non-fatal, like every other per-node problem: the step runs. It simply always does the
 * same thing.
 */
function decidesNothing(kind: WorkflowNode["kind"], source: string, shape: NodeShape): string | undefined {
    const known = shape.inputs.map((port) => port.id);
    const names = namesIn(source);
    const stray = names.filter((name) => !known.includes(name));
    const has = known.length > 0 ? known.join(", ") : "nothing";
    // The example is worth more than the rule: what is wanted is a *comparison*, and both mistakes
    // are attempts at one with a half of it missing.
    const instead = known.includes("value") ? ' — for instance value == "urgent".' : ".";

    if (stray.length > 0) {
        return (
            `${stray.join(" and ")} ${stray.length === 1 ? "is" : "are"} not something this step has, so ` +
            `${stray.length === 1 ? "it is" : "they are"} always empty. It has: ${has}. ` +
            `Compare one of those against text instead${instead}`
        );
    }
    if (kind === "branch" && names.length === 0 && known.length > 0) {
        return (
            "This condition reads none of the step's inputs, so it decides the same way every time. " +
            `It has: ${has}. Compare one of those against text${instead}`
        );
    }
    return undefined;
}

/**
 * Reaching into something that is not an object.
 *
 * The third of this family, and the one that needs the wires rather than the node alone: `value` is
 * whatever is plugged into it, so whether `value.urgent` means anything is a fact about the *edge*.
 * Reading a property of a boolean or a string is `null` — not an error — so the branch never fires,
 * the run history says "no", and the graph looks finished. It is the exact graph a model produces
 * when it has asked a model for `{summary, urgent}` and then wires the `urgent` port, rather than the
 * whole answer, into the condition (ADR 0057).
 *
 * Only checked where the wire says what it carries. An unwired port has its own complaint already,
 * and `any` and `object` are both legitimate things to reach into.
 */
function reachProblems(planned: PlannedNode, nodes: Map<string, PlannedNode>): string[] {
    const source =
        planned.node.kind === "transform"
            ? planned.node.config.expression
            : planned.node.kind === "branch"
              ? planned.node.config.condition
              : undefined;
    if (typeof source !== "string" || checkExpression(source)) {
        return [];
    }

    const messages: string[] = [];
    for (const { name, property } of membersIn(source)) {
        const [edge] = planned.incoming.get(name) ?? [];
        if (!edge) {
            continue;
        }
        const from = nodes.get(edge.from);
        const port = from && portOf(from.shape.outputs, edge.fromPort);
        if (!from || !port || port.type === "object" || port.type === "any") {
            continue;
        }
        messages.push(
            `${name} comes from ${from.label}'s ${port.label}, which carries ${port.type}, so ` +
                `${name}.${property} is always empty. Wire the whole answer in, or test ${name} itself.`
        );
    }
    return messages;
}

/**
 * Each node's in-degree and children over the graph's edges, a pair wired twice counted once. A node
 * wired to itself is reported as fatal and its wire left out; a wire to an unknown node is ignored.
 */
function dependencies(
    graph: WorkflowGraph,
    nodes: Map<string, PlannedNode>,
    problems: GraphProblem[]
): { inDegree: Map<string, number>; outgoing: Map<string, string[]> } {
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
    return { inDegree, outgoing };
}

/**
 * Kahn's algorithm, and the cycle report is the reason it is written out rather than done with a
 * depth-first walk: what is left over when nothing has an in-degree of zero *is* the cycle, and
 * naming those nodes is the difference between "this graph has a loop" and a red ring drawn round the
 * three boxes that are in it.
 */
function topological(graph: WorkflowGraph, nodes: Map<string, PlannedNode>, problems: GraphProblem[]): string[] {
    const { inDegree, outgoing } = dependencies(graph, nodes, problems);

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
