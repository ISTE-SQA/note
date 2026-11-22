import type { WorkflowGraph } from "@note/protocol";
import { shapeOf, type NodeContext } from "./workflow-nodes.js";

/**
 * Where the boxes go, when somebody would rather not place them (ADR 0037).
 *
 * ### Why this is here and not in the canvas
 *
 * It is a pure function of the graph and the catalogue — the same two things `plan()` reads — and it
 * has to agree with the shape of the card the canvas draws. Keeping it beside the planner makes it
 * testable without a browser, which is the only way to check a layout claim ("nothing overlaps",
 * "every wire points right") rather than to look at a screenshot and believe it.
 *
 * ### The algorithm, and what it deliberately is not
 *
 * A layered draw, in three passes:
 *
 *  1. **Layer by longest path.** A node sits one column to the right of the furthest-right thing that
 *     feeds it. Longest path rather than shortest, so a wire never points backwards: the whole promise
 *     of a left-to-right canvas is that reading it in reading order is reading the order it runs in.
 *  2. **Order within a layer by the barycentre** of what feeds each node — the mean row of its
 *     predecessors — which is the classical way to take the crossings out without solving anything
 *     NP-hard. One pass is enough at this size; a graph with forty nodes on a screen is already a
 *     graph nobody can read, and iterating would buy a tidier picture of an unreadable thing.
 *  3. **Stack, measured.** A card is 240 wide and as tall as its port list, so the rows of a column
 *     are packed against the actual heights rather than a constant — otherwise a trigger with ten
 *     ports sits on top of whatever the layout put beneath it.
 *
 * It is **not** a graph-drawing library. No dummy nodes for edges that span several layers, no
 * iteration to a fixed point, no edge routing. Those are the things a dependency would bring, and the
 * question they answer is not the one being asked: this exists so that a canvas somebody has stopped
 * arranging can be made legible in one click, and so that a graph written by a script — a seed, an
 * import — does not have to invent coordinates.
 *
 * A cycle cannot happen (the canvas refuses a wire that closes one and the planner calls it fatal),
 * but this is total anyway: a node reachable only through a cycle keeps its layer at zero rather than
 * looping forever, so a document written by something other than the canvas still lays out.
 */

/** The card's width, from `WorkflowNodeCard.vue`. Both numbers below come from the same file. */
const cardWidth = 240;
/** Header, footer and the padding around the port rows — everything that is not a port. */
const cardChrome = 94;
/** One port row. */
const portRow = 22;

export interface LayoutOptions {
    /** The gap between one column of cards and the next. */
    columnGap?: number;
    /** The gap between one card and the one below it. */
    rowGap?: number;
    /** Where the top-left of the first card lands. */
    origin?: { x: number; y: number };
}

export interface LayoutPosition {
    x: number;
    y: number;
}

/**
 * Positions for every node in the graph, keyed by node id.
 *
 * Returns positions rather than a new graph: the caller writes them into the CRDT one at a time (or,
 * better, in one transaction), and a function that returned a whole graph would invite somebody to
 * write it back wholesale — which is exactly the last-write-wins-over-everything that ADR 0037's
 * per-node map exists to avoid.
 */
export function layoutGraph(
    graph: WorkflowGraph,
    ctx: NodeContext,
    options: LayoutOptions = {}
): Map<string, LayoutPosition> {
    const columnGap = options.columnGap ?? 80;
    const rowGap = options.rowGap ?? 40;
    const origin = options.origin ?? { x: 0, y: 0 };

    const positions = new Map<string, LayoutPosition>();
    if (graph.nodes.length === 0) {
        return positions;
    }

    const { order, index, incoming, outgoing } = adjacencyOf(graph);

    const layer = layersOf(order, incoming, outgoing);

    // Rows within each layer: the barycentre of the previous layer's rows, and — for a node with
    // nothing feeding it — its place in the document, so two triggers stay in the order they were
    // added rather than swapping every time the graph is laid out.
    const byLayer = new Map<number, string[]>();
    for (const id of order) {
        const at = layer.get(id)!;
        byLayer.set(at, [...(byLayer.get(at) ?? []), id]);
    }

    const row = rowsOf(byLayer, incoming, index);

    // And the coordinates. Heights are measured per card, so a column of tall triggers does not
    // overlap the column beside it.
    const heights = new Map(graph.nodes.map((node) => [node.id, heightOf(node, ctx)]));
    for (const at of [...byLayer.keys()].sort((a, b) => a - b)) {
        const ids = [...byLayer.get(at)!].sort((a, b) => row.get(a)! - row.get(b)!);
        let y = origin.y;
        for (const id of ids) {
            positions.set(id, { x: origin.x + at * (cardWidth + columnGap), y });
            y += heights.get(id)! + rowGap;
        }
    }

    // Each column centred against the tallest, so a graph that fans out reads as a spine with things
    // hanging off it rather than as a staircase.
    centreColumns(positions, byLayer, heights, rowGap);

    return positions;
}

/**
 * The nodes in document order, each one's place in it, and the edges as parents and children per
 * node — self-loops and edges to an unknown node left out.
 */
function adjacencyOf(graph: WorkflowGraph): {
    order: string[];
    index: Map<string, number>;
    incoming: Map<string, string[]>;
    outgoing: Map<string, string[]>;
} {
    const order = graph.nodes.map((node) => node.id);
    const index = new Map(order.map((id, at) => [id, at]));
    const incoming = new Map<string, string[]>(order.map((id) => [id, []]));
    const outgoing = new Map<string, string[]>(order.map((id) => [id, []]));
    for (const edge of graph.edges) {
        if (!incoming.has(edge.to) || !outgoing.has(edge.from) || edge.from === edge.to) {
            continue;
        }
        incoming.get(edge.to)!.push(edge.from);
        outgoing.get(edge.from)!.push(edge.to);
    }
    return { order, index, incoming, outgoing };
}

/**
 * Each node's row within its layer, layers taken left to right: ordered by the barycentre of its
 * parents' rows, ties and parentless nodes by their place in the document (`index`).
 */
function rowsOf(
    byLayer: Map<number, string[]>,
    incoming: Map<string, string[]>,
    index: Map<string, number>
): Map<string, number> {
    const row = new Map<string, number>();
    for (const at of [...byLayer.keys()].sort((a, b) => a - b)) {
        const ids = byLayer.get(at)!;
        const weighted = ids.map((id) => {
            const parents = (incoming.get(id) ?? []).filter((parent) => row.has(parent));
            const barycentre =
                parents.length > 0
                    ? parents.reduce((total, parent) => total + row.get(parent)!, 0) / parents.length
                    : Number.POSITIVE_INFINITY;
            return { id, barycentre };
        });
        weighted
            .sort((a, b) => a.barycentre - b.barycentre || index.get(a.id)! - index.get(b.id)!)
            .forEach((entry, at) => row.set(entry.id, at));
    }
    return row;
}

/** Shifts every column of `positions` down so that it is centred against the tallest column. */
function centreColumns(
    positions: Map<string, LayoutPosition>,
    byLayer: Map<number, string[]>,
    heights: Map<string, number>,
    rowGap: number
): void {
    const tallest = Math.max(
        ...[...byLayer.values()].map((ids) => ids.reduce((total, id) => total + heights.get(id)! + rowGap, -rowGap))
    );
    for (const ids of byLayer.values()) {
        const height = ids.reduce((total, id) => total + heights.get(id)! + rowGap, -rowGap);
        const shift = Math.round((tallest - height) / 2);
        for (const id of ids) {
            const position = positions.get(id)!;
            positions.set(id, { x: position.x, y: position.y + shift });
        }
    }
}

/**
 * The column each node belongs in: one past the furthest of the things that feed it.
 *
 * Written as a relaxation rather than as a recursion because it has to be total. A cycle would send a
 * depth-first walk round forever and a topological sort would simply refuse; repeatedly pushing nodes
 * rightwards, bounded by the number of nodes, settles on the right answer for any acyclic graph and
 * stops at *an* answer for a cyclic one.
 */
function layersOf(
    order: string[],
    incoming: Map<string, string[]>,
    outgoing: Map<string, string[]>
): Map<string, number> {
    const layer = new Map(order.map((id) => [id, 0]));
    for (let pass = 0; pass < order.length; pass += 1) {
        let moved = false;
        for (const id of order) {
            for (const child of outgoing.get(id) ?? []) {
                const wanted = layer.get(id)! + 1;
                if (wanted > layer.get(child)! && wanted <= order.length) {
                    layer.set(child, wanted);
                    moved = true;
                }
            }
        }
        if (!moved) {
            break;
        }
    }
    // A node nothing feeds belongs at the left edge even if the relaxation pushed it: that only
    // happens inside a cycle, where "the left edge" is as good an answer as any.
    for (const id of order) {
        if ((incoming.get(id) ?? []).length === 0) {
            layer.set(id, 0);
        }
    }
    return layer;
}

/** A card's height, from the number of port rows it draws. */
function heightOf(node: WorkflowGraph["nodes"][number], ctx: NodeContext): number {
    const shape = shapeOf(node, ctx);
    return cardChrome + Math.max(shape.inputs.length, shape.outputs.length) * portRow;
}
