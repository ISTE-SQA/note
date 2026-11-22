import {
    layoutGraph,
    plan,
    putEdge,
    putNode,
    readGraph,
    removeEdge,
    removeNode,
    setEnabled,
    type NodeContext
} from "@note/container-model";
import { workflowGraphSchema, type WorkflowGraph, type WorkflowNode, type WorkflowNodeTemplate } from "@note/protocol";
import { buildCatalogue, buildContainerTypes } from "./catalogue.js";
import { buildRegistry, type OperationDeps } from "../agent/operations/index.js";
import type { ContainerTypeRegistry } from "../containers/registry.js";
import type { CrdtService } from "../crdt/service.js";
import type { PluginRegistry } from "../plugins/registry.js";

/**
 * Writing a graph from a description of it (ADR 0057).
 *
 * The canvas is a **drawing** tool and this is a **writing** one, for the caller that has no pointer:
 * the assistant. Everything it needs was already here — the catalogue says what steps exist and what
 * ports they have, `layoutGraph` invents coordinates for a graph nobody has arranged, and `plan()`
 * says what is wrong with the result in the same words the canvas underlines in red. What was missing
 * was a door, and this is it.
 *
 * ### A node names a **step**, not a kind and a config
 *
 * A node in the document is a `kind` plus a `config` whose shape depends on the kind — `operate` with
 * `config.operation`, `transform` with an expression and an input list, `trigger` with an id from a
 * plugin manifest. That is the right storage and a poor thing to ask anybody to compose from memory,
 * and a model asked to do it produces `kind: "operate"` with the operation name in the label about as
 * often as not.
 *
 * A **template id** is one string out of a list the caller can read (`list_workflow_steps`), and the
 * catalogue already carries the kind and the base config for each. So `step: "operate:create_container"`
 * resolves to both, and what the caller supplies in `config` is merged over the template's own — which
 * is exactly what the picker does when a person drags a row onto the canvas.
 *
 * ### It replaces, and it never switches anything on
 *
 * Replacing is the honest semantic for "write the workflow": a merge would need a rule for what
 * happens to a node the caller did not mention, and every answer to that is a surprise. It is stated
 * in the operation's description, and reading the graph first is the caller's job.
 *
 * ### A graph written here is off
 *
 * `enabled` is not an argument, and writing a graph **switches the workflow off** — not "unless it was
 * already on", which is the same rule with a hole in it: what somebody turned on was the graph that
 * was there a moment ago, and their acceptance of that one does not transfer to this one.
 *
 * The thing being guarded is not what a single step may do. A run acts as the person who owns it, out
 * of the same registry the assistant itself calls, so a graph cannot reach further than the assistant
 * could reach directly, and a `confirm` step parks the run and asks exactly as it would in a chat.
 * What is different is that **turning a workflow on is standing authority rather than one act**: it
 * runs again and again, on events nobody watched, at three in the morning, and the approval it raises
 * arrives in a notification centre hours later with none of the conversation that produced it. That is
 * a thing to accept deliberately, having looked at the picture — so authoring is the assistant's and
 * switching on is the person's, on the canvas, where the graph is drawn.
 */

export interface WorkflowNodeSpec {
    /** The caller's own id for this step. What its wires refer to, and what it is stored under. */
    id: string;
    /** A template id from the catalogue: `read`, `analyze`, `operate:create_container`, `trigger:mail.received`. */
    step: string;
    label?: string;
    /** Merged over the template's own configuration. */
    config?: Record<string, unknown>;
    x?: number;
    y?: number;
}

export interface WorkflowEdgeSpec {
    from: string;
    fromPort: string;
    to: string;
    toPort: string;
}

export interface GraphSpec {
    nodes: WorkflowNodeSpec[];
    edges: WorkflowEdgeSpec[];
}

export interface WriteResult {
    graph: WorkflowGraph;
    /** Whether this rewrote a graph that was live. It is not live now — see {@link WorkflowAuthoring}. */
    wasEnabled: boolean;
    /** What the planner makes of the result — the same sentences the canvas draws under a box. */
    problems: { step: string; message: string; fatal: boolean }[];
    /** Whether it could run at all as written. A cycle is fatal; an unfinished prompt is not. */
    fatal: boolean;
}

/** The half of this the operations use. Keeps their dependency on the workflow half one-way. */
export interface WorkflowAuthor {
    steps(): Promise<WorkflowNodeTemplate[]>;
    /** The graph as it stands, for a caller about to replace it. */
    read(containerId: string): Promise<WorkflowGraph>;
    write(containerId: string, spec: GraphSpec): Promise<WriteResult>;
}

export interface WorkflowAuthoringDeps {
    crdt: CrdtService;
    plugins: PluginRegistry;
    types: ContainerTypeRegistry;
    /** The same object the agent's own tools are built from; the catalogue is assembled out of it. */
    operations: OperationDeps;
    /** So a canvas open on the graph shows the change rather than waiting for a reload. */
    publish: (containerId: string, payload: Uint8Array) => void;
}

/** Node ids are the caller's, so they are checked rather than trusted: they end up as document keys. */
const idPattern = /^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,79}$/;

const maxNodes = 60;
const maxEdges = 120;

/** Reads and writes a workflow graph from a step-by-step description, for callers with no canvas. */
export class WorkflowAuthoring implements WorkflowAuthor {
    constructor(private readonly deps: WorkflowAuthoringDeps) {}

    /**
     * Every step that may be used, right now.
     *
     * Assembled per call out of the operation registry, exactly as `Workflows.catalogue()` does and
     * for the same reason: installing a plugin adds triggers and verbs, and a list built at boot
     * offers what has been uninstalled.
     */
    async steps(): Promise<WorkflowNodeTemplate[]> {
        return buildCatalogue(this.deps.plugins, await buildRegistry(this.deps.operations));
    }

    private async context(): Promise<NodeContext> {
        const [templates, containerTypes] = await Promise.all([this.steps(), buildContainerTypes(this.deps.types)]);
        return { templates, containerTypes };
    }

    /**
     * The graph, as it is stored (ADR 0057).
     *
     * The other half of "read it first if you are changing one", which ADR 0057 asked of every caller
     * of {@link write} and gave none of them a way to do: the text projection is prose written for a
     * reader and an index — a step's label and its one quotable line, with the wires collapsed into
     * "after X and Y" — so a caller rebuilding a graph from it loses the ports, the bindings and the
     * trigger's own filters, and writes them back as nothing.
     *
     * No permission check, as {@link write} has none: the operation is where "who may do this" is
     * answered, once, exactly as `ContentWriter.apply` splits it.
     */
    async read(containerId: string): Promise<WorkflowGraph> {
        return readGraph(await this.deps.crdt.document(containerId));
    }

    /**
     * Replaces the graph. The permission check is the caller's, exactly as it is for
     * `ContentWriter.apply` — "who may do this" and "what it does" are not answered twice.
     */
    async write(containerId: string, spec: GraphSpec): Promise<WriteResult> {
        const ctx = await this.context();
        const graph = build(spec, ctx);

        let wasEnabled = false;
        const applied = await this.deps.crdt.mutate(containerId, "content", (doc) => {
            // Read and clear inside the mutation, so what is removed is what is actually there rather
            // than what was there when the request arrived.
            const existing = readGraph(doc);
            wasEnabled = existing.enabled;
            for (const edge of existing.edges) {
                removeEdge(doc, edge.id);
            }
            for (const node of existing.nodes) {
                removeNode(doc, node.id);
            }
            for (const node of graph.nodes) {
                putNode(doc, node);
            }
            for (const edge of graph.edges) {
                putEdge(doc, edge);
            }
            // Off, in the same write. Not "off unless it was already on": what somebody switched on
            // was the graph that was here a moment ago, and their acceptance of that one does not
            // carry over to this one. The switch is on the canvas, next to the picture.
            setEnabled(doc, false);
        });
        if (applied) {
            this.deps.publish(containerId, applied.payload);
        }

        const planned = plan(graph, ctx);
        const labelled = new Map(graph.nodes.map((node) => [node.id, node.label || node.id]));
        return {
            graph,
            wasEnabled,
            problems: planned.problems.map((problem) => ({
                step: labelled.get(problem.nodeId) ?? problem.nodeId,
                message: problem.message,
                fatal: problem.fatal
            })),
            fatal: planned.fatal
        };
    }
}

/**
 * The specification as a graph, or an error a caller can act on.
 *
 * Refuses exactly two things — a step that does not exist and a wire to a node that does not — and
 * both because they cannot be *represented*: there is no kind to store for an unknown template, and
 * an edge to a missing node is a dangling key. Everything else is written and reported instead. A
 * half-finished graph is an ordinary state for a workflow somebody is still building, and a door that
 * refused one would make it impossible to build a workflow in more than one step.
 */
export function build(spec: GraphSpec, ctx: NodeContext): WorkflowGraph {
    if (spec.nodes.length === 0) {
        throw new Error("A workflow needs at least one step.");
    }
    if (spec.nodes.length > maxNodes || spec.edges.length > maxEdges) {
        throw new Error(`A workflow may have ${maxNodes} steps and ${maxEdges} wires; that is more.`);
    }

    const byStep = new Map(ctx.templates.map((template) => [template.id, template]));
    const seen = new Set<string>();
    const nodes: WorkflowNode[] = [];
    let positioned = true;

    for (const given of spec.nodes) {
        if (!idPattern.test(given.id)) {
            throw new Error(`"${given.id}" is not a usable step id. Use letters, digits, dots or dashes.`);
        }
        if (seen.has(given.id)) {
            throw new Error(`Two steps are both called "${given.id}". Every step needs its own id.`);
        }
        seen.add(given.id);

        const template = byStep.get(given.step);
        if (!template) {
            throw new Error(
                `There is no step called "${given.step}". ${suggest(given.step, ctx.templates)} ` +
                    "Use list_workflow_steps to see what there is."
            );
        }
        if (given.x === undefined || given.y === undefined) {
            positioned = false;
        }
        nodes.push({
            id: given.id,
            kind: template.kind,
            x: given.x ?? 0,
            y: given.y ?? 0,
            ...(given.label ? { label: given.label.slice(0, 200) } : {}),
            // The template's configuration first: a preset's expression and input list, an
            // operation's name, a trigger's id. What the caller says wins over it, and what the
            // caller does not mention keeps the template's answer.
            config: { ...template.config, ...(given.config ?? {}) }
        });
    }

    const edges = wiresOf(spec.edges, seen);

    const graph = workflowGraphSchema.parse({ nodes, edges, enabled: false });
    if (!positioned) {
        // Nobody has arranged this one, so it is arranged for them — `layoutGraph` is the pure
        // synchronous layout that exists for exactly this caller: a script inventing coordinates for
        // a graph nobody has looked at yet.
        arrange(graph, ctx);
    }
    return graph;
}

/**
 * The specification's wires as edges with stable ids. Throws when an end names no step in `seen`,
 * checking each wire's `from` before its `to`.
 */
function wiresOf(
    specEdges: readonly WorkflowEdgeSpec[],
    seen: ReadonlySet<string>
): { id: string; from: string; fromPort: string; to: string; toPort: string }[] {
    return specEdges.map((edge) => {
        for (const [end, id] of [
            ["from", edge.from],
            ["to", edge.to]
        ] as const) {
            if (!seen.has(id)) {
                throw new Error(`A wire's "${end}" names "${id}", which is not one of the steps.`);
            }
        }
        return {
            // Readable and stable: writing the same graph twice writes the same edge keys, so a
            // second call that changes one step does not churn every wire in the document.
            id: `${edge.from}:${edge.fromPort}->${edge.to}:${edge.toPort}`.slice(0, 80),
            from: edge.from,
            fromPort: edge.fromPort,
            to: edge.to,
            toPort: edge.toPort
        };
    });
}

/** Moves every node `layoutGraph` places to where it places it, in place. */
function arrange(graph: WorkflowGraph, ctx: NodeContext): void {
    const laid = layoutGraph(graph, ctx);
    for (const node of graph.nodes) {
        const at = laid.get(node.id);
        if (at) {
            node.x = at.x;
            node.y = at.y;
        }
    }
}

/** The nearest few names, for an error that teaches instead of merely refusing. */
function suggest(wanted: string, templates: readonly WorkflowNodeTemplate[]): string {
    const needle = wanted.toLowerCase().replace(/^[a-z]+:/, "");
    const close = templates
        .filter(
            (template) => template.id.toLowerCase().includes(needle) || template.label.toLowerCase().includes(needle)
        )
        .slice(0, 4)
        .map((template) => `${template.id} (${template.label})`);
    return close.length > 0 ? `Did you mean ${close.join(", ")}?` : "";
}
