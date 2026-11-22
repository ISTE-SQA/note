// Types only, exactly as `tree-document.ts` says: this package holds no runtime Loro, both callers
// hand in a real `LoroDoc`, and that is what lets the browser's WASM build and Node's native build
// share one implementation of the layout.
import type { LoroDoc, LoroMap } from "loro-crdt";
import {
    emptyGraph,
    workflowNodeKinds,
    type WorkflowEdge,
    type WorkflowGraph,
    type WorkflowNode,
    type WorkflowNodeKind,
    type WorkflowWaypoint
} from "@note/protocol";

/**
 * The `workflow@1` CRDT layout (Note.md §8.2, ADR 0037).
 *
 * ### Why a document rather than `container.config`
 *
 * An event's fields are configuration (ADR 0021) because they are four short values one person sets.
 * A graph is not that. It is a canvas people drag things around on, it is edited over minutes rather
 * than typed in one go, and two windows open on one is an ordinary thing rather than a mistake — so
 * the platform's own answer applies: CRDT semantics decide, and there is no conflict UI (D3). A
 * config blob would have made "two people moved a node" a last-write-wins over the *entire graph*,
 * losing the other person's new node rather than the other person's position for one.
 *
 * ### The layout
 *
 * ```
 * nodes : LoroMap<nodeId, { kind, x, y, label?, config }>
 * edges : LoroMap<edgeId, { from, fromPort, to, toPort, waypoints? }>
 * meta  : LoroMap          { enabled }
 * ```
 *
 * Maps keyed by id rather than lists, and that is the decision that makes the merge behave. Two
 * people adding a node concurrently is two writes to two different keys, which merges to both; the
 * same edit against a list is two inserts whose order nobody agreed on.
 *
 * **A node is one plain value, not a nested map.** Merging is therefore per node — the finest grain
 * that anybody actually edits at, because a node's position, its kind and its prompt are all set by
 * whoever has that box selected. It also keeps this file honest: a nested container needs a
 * `new LoroMap()`, which is a runtime import of Loro, which is the one thing the header forbids and
 * the reason the same code can run in both a WASM browser build and a native Node one.
 *
 * ### Reading is total
 *
 * {@link readGraph} never throws and never refuses. A document written by a newer build, a node with
 * a kind this build has never heard of, a `config` left half-written — all of it comes back as a
 * graph with the unreadable parts dropped, because the alternative is a canvas that will not open.
 * Whether a graph can be *run* is a separate and much stricter question, asked by the server in
 * `workflows/graph.ts`, and that one is allowed to refuse.
 */

export const workflowSchemaName = "workflow@1";

const nodesKey = "nodes";
const edgesKey = "edges";
const metaKey = "meta";

const kinds = new Set<string>(workflowNodeKinds);

type AnyMap = LoroMap<Record<string, unknown>>;

const nodesOf = (doc: LoroDoc): AnyMap => doc.getMap(nodesKey) as AnyMap;
const edgesOf = (doc: LoroDoc): AnyMap => doc.getMap(edgesKey) as AnyMap;
const metaOf = (doc: LoroDoc): AnyMap => doc.getMap(metaKey) as AnyMap;

function record(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function str(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

function num(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * A wire's bends, defensively.
 *
 * Read rather than trusted because this is a CRDT: the value on the other side of the socket was
 * written by a peer, and a peer is a version of this code that may be older than the field. Anything
 * that is not a finite pair is dropped, and the cap is applied on the way in as well as on the way
 * out — an edge with ten thousand bends is not a wire anybody drew, and it must not become a path
 * with ten thousand segments in it.
 */
function waypointsOf(value: unknown): WorkflowWaypoint[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value
        .flatMap((entry) => {
            const point = record(entry);
            return point && typeof point.x === "number" && typeof point.y === "number" ? [point] : [];
        })
        .filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y))
        .slice(0, maxWaypoints)
        .map((point) => ({ x: point.x as number, y: point.y as number }));
}

/** The protocol's cap on a wire's bends, applied on both sides of the document. */
const maxWaypoints = 24;

/** Every entry of one of the two maps, as plain records, in key order. */
function entries(map: AnyMap): [string, Record<string, unknown>][] {
    const plain = record(map.toJSON()) ?? {};
    return Object.entries(plain)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .flatMap(([id, value]) => {
            const data = record(value);
            return data ? [[id, data] as [string, Record<string, unknown>]] : [];
        });
}

/**
 * The graph as it stands. Nodes come back in id order, which is creation order in practice because
 * ids are uuidv7 — so a canvas redraws stably and a diff of two reads is legible.
 */
export function readGraph(doc: LoroDoc): WorkflowGraph {
    const graph = emptyGraph();

    for (const [id, data] of entries(nodesOf(doc))) {
        const kind = str(data.kind);
        if (!kind || !kinds.has(kind)) {
            continue;
        }
        const node: WorkflowNode = {
            id,
            kind: kind as WorkflowNodeKind,
            x: num(data.x),
            y: num(data.y),
            config: record(data.config) ?? {}
        };
        const label = str(data.label);
        if (label !== undefined) {
            node.label = label;
        }
        graph.nodes.push(node);
    }

    const present = new Set(graph.nodes.map((node) => node.id));
    for (const [id, data] of entries(edgesOf(doc))) {
        const from = str(data.from);
        const to = str(data.to);
        const fromPort = str(data.fromPort);
        const toPort = str(data.toPort);
        // An edge whose ends are gone is dropped rather than kept as a dangling wire. It is the
        // ordinary outcome of one person deleting a node while another was drawing to it, and the
        // canvas must not have to render it.
        if (!from || !to || !fromPort || !toPort || !present.has(from) || !present.has(to)) {
            continue;
        }
        const edge: WorkflowEdge = { id, from, fromPort, to, toPort };
        const waypoints = waypointsOf(data.waypoints);
        if (waypoints.length > 0) {
            edge.waypoints = waypoints;
        }
        graph.edges.push(edge);
    }

    graph.enabled = metaOf(doc).get("enabled") === true;
    return graph;
}

/** Whether the document has ever been written to. A fresh workflow container's is empty. */
export function isEmpty(doc: LoroDoc): boolean {
    return nodesOf(doc).size === 0 && edgesOf(doc).size === 0;
}

function nodeValue(node: WorkflowNode): Record<string, unknown> {
    return {
        kind: node.kind,
        x: node.x,
        y: node.y,
        config: node.config,
        ...(node.label !== undefined && { label: node.label })
    };
}

/** Writes a node whole, under its id — a new one, or a replacement of what that id held. */
export function putNode(doc: LoroDoc, node: WorkflowNode): void {
    nodesOf(doc).set(node.id, nodeValue(node));
}

/**
 * Read, change one part, write the whole node back.
 *
 * The three mutators below are all this shape, and it is worth naming why that is fine here and not
 * a general licence: a node value is a handful of scalars and one small configuration object, so
 * rewriting it costs a fraction of what a nested container's bookkeeping would, and a write that
 * loses a concurrent edit to the *same node* loses something nobody was making — two people do not
 * drag one box at once.
 */
function amend(doc: LoroDoc, nodeId: string, change: (data: Record<string, unknown>) => void): void {
    const nodes = nodesOf(doc);
    const data = record(nodes.get(nodeId));
    if (!data) {
        return;
    }
    const next = { ...data };
    change(next);
    nodes.set(nodeId, next);
}

/** Moves a node to a new position on the canvas. */
export function moveNode(doc: LoroDoc, nodeId: string, x: number, y: number): void {
    amend(doc, nodeId, (data) => {
        data.x = x;
        data.y = y;
    });
}

/** Replaces a node's configuration. */
export function configureNode(doc: LoroDoc, nodeId: string, config: Record<string, unknown>): void {
    amend(doc, nodeId, (data) => {
        data.config = config;
    });
}

/** Renames a node; an empty or missing label goes back to the default one. */
export function labelNode(doc: LoroDoc, nodeId: string, label: string | undefined): void {
    amend(doc, nodeId, (data) => {
        if (label === undefined || label === "") {
            delete data.label;
        } else {
            data.label = label;
        }
    });
}

/** Deletes a node and every wire into or out of it. */
export function removeNode(doc: LoroDoc, nodeId: string): void {
    nodesOf(doc).delete(nodeId);
    // The wires go with it. `readGraph` would drop them anyway, but leaving them in the document
    // means every future read pays for them, and a peer that reconnects gets them back.
    const edges = edgesOf(doc);
    for (const [id, data] of entries(edges)) {
        if (data.from === nodeId || data.to === nodeId) {
            edges.delete(id);
        }
    }
}

/** Writes a wire whole, under its id, with its bends when it has any. */
export function putEdge(doc: LoroDoc, edge: WorkflowEdge): void {
    edgesOf(doc).set(edge.id, {
        from: edge.from,
        fromPort: edge.fromPort,
        to: edge.to,
        toPort: edge.toPort,
        ...(edge.waypoints && edge.waypoints.length > 0 && { waypoints: waypointsOf(edge.waypoints) })
    });
}

/**
 * The route a wire takes, replaced wholesale.
 *
 * Wholesale rather than per-point for the reason {@link amend} gives for a node: a route is a handful
 * of numbers that mean nothing apart from one another, and two people do not drag one wire at once.
 * An empty list **removes** the field rather than storing `[]`, so "nobody has routed this" stays one
 * state rather than two that render the same and compare differently.
 */
export function routeEdge(doc: LoroDoc, edgeId: string, waypoints: readonly WorkflowWaypoint[]): void {
    const edges = edgesOf(doc);
    const data = record(edges.get(edgeId));
    if (!data) {
        return;
    }
    const next = { ...data };
    const points = waypointsOf(waypoints);
    if (points.length === 0) {
        delete next.waypoints;
    } else {
        next.waypoints = points;
    }
    edges.set(edgeId, next);
}

/** Deletes one wire. */
export function removeEdge(doc: LoroDoc, edgeId: string): void {
    edgesOf(doc).delete(edgeId);
}

/** Turns the workflow's triggers on or off. */
export function setEnabled(doc: LoroDoc, enabled: boolean): void {
    metaOf(doc).set("enabled", enabled);
}
