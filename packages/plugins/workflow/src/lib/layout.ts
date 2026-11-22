import type { ElkExtendedEdge, ElkNode, ElkPort } from "elkjs";
import type { WorkflowGraph, WorkflowWaypoint } from "@note/protocol";

/**
 * Tidying the canvas, with a real graph-drawing library (Note.md §8.2, ADR 0037).
 *
 * ### Why this is not `layoutGraph`
 *
 * `container-model`'s `layoutGraph` stays exactly where it is and goes on being what a *script* uses:
 * it is pure, synchronous, dependency-free and tested without a browser, which is what a seed or an
 * import needs when it has to invent coordinates for a graph nobody will look at first. Its own
 * header is honest about the ceiling — "it is **not** a graph-drawing library. No dummy nodes for
 * edges that span several layers, no iteration to a fixed point, no edge routing" — and those three
 * absences are exactly what a person pressing *Tidy* notices:
 *
 *  - an edge from the first column to the fourth was drawn **straight through** whatever the second
 *    and third columns happened to contain, because nothing reserved a lane for it;
 *  - one barycentre pass leaves crossings that a second and third would have taken out, so a graph
 *    that fans out and rejoins came back tidy-ish rather than tidy;
 *  - every wire was a bezier between two handles regardless of what stood between them.
 *
 * ELK's `layered` is the Sugiyama pipeline those three things are missing from, and it is worth a
 * dependency here because the alternative is reimplementing it. It runs **in the browser, on demand**
 * — a dynamic import, so the 1.6MB of it is a chunk that the canvas fetches the first time somebody
 * presses the button and never on the path that merely opens a workflow.
 *
 * ### It is asked about the real boxes
 *
 * Sizes and port offsets come from what vue-flow has **measured**, not from constants copied out of
 * the card component. That is the difference between a layout that is right and one that is right
 * until somebody changes a padding: a node's height depends on its port count, its problem lines and
 * whether a run is being replayed on it, and only the DOM knows. {@link MeasuredNode} is that
 * measurement, and the caller — which has the vue-flow store — is what produces it.
 *
 * Ports are declared to ELK at their measured offsets with `FIXED_POS`, which is what makes the
 * routing meaningful: told where the handles are, ELK infers the side from the position and lands its
 * orthogonal segments *on* them, so the bend points it returns are a route between the two dots
 * rather than between two rectangles.
 *
 * ### What comes back
 *
 * Positions **and** routes. The routes are the interesting half: ELK's bend points become the edge's
 * `waypoints` (ADR 0037's wire, extended), so an automatic layout produces wires that go round the
 * boxes instead of through them — and a person who does not like one can then drag it, because a
 * waypoint put there by ELK and a waypoint put there by a pointer are the same field.
 */

/** One box as the canvas has actually measured it. Coordinates are relative to the node's top-left. */
export interface MeasuredNode {
    id: string;
    width: number;
    height: number;
    ports: { id: string; x: number; y: number; side: "input" | "output" }[];
}

export interface LayoutResult {
    positions: Map<string, { x: number; y: number }>;
    /** Bend points per edge id. An edge that came back straight is absent rather than present-and-empty. */
    routes: Map<string, WorkflowWaypoint[]>;
}

export interface ElkLayoutOptions {
    /** Where the top-left of the result lands, so a tidy does not walk the graph towards the origin. */
    origin?: { x: number; y: number };
}

/**
 * The card, when nothing has measured it.
 *
 * Only reached for a node vue-flow has not sized yet — a graph laid out in the same tick it arrived
 * in. The numbers agree with `WorkflowNodeCard.vue` and with `container-model`'s `workflow-layout.ts`,
 * and the disagreement that matters (a node whose height depends on its ports) is why the measured
 * path is the one this is a fallback for.
 */
const fallbackWidth = 240;
const fallbackHeight = 116;

/**
 * The layout options, and the four that are load-bearing.
 *
 * `edgeRouting: ORTHOGONAL` is what produces bend points at all — the default (`UNDEFINED`, which
 * resolves to polyline for `layered`) returns sections with no bends and the routes come back empty,
 * which looks exactly like the feature not working.
 *
 * `nodePlacement.strategy: NETWORK_SIMPLEX` is the one that makes a spine read as a spine: the
 * cheaper strategies leave a long chain stepping up and down between layers for no reason a reader
 * can see.
 *
 * `crossingMinimization` and `thoroughness` are the two passes `layoutGraph` cannot afford to have,
 * being one sweep with no iteration. This is where the crossings a hand layout leaves behind go.
 *
 * `spacing.*` are in the same units as everything else here (pixels) and are chosen against the card:
 * 80 between layers matches the column gap the canvas already used, and 32 between nodes is enough
 * that two boxes in a column read as two rather than as a stack.
 */
const layoutOptions: Record<string, string> = {
    "elk.algorithm": "layered",
    "elk.direction": "RIGHT",
    "elk.edgeRouting": "ORTHOGONAL",
    "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
    "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
    "elk.layered.thoroughness": "12",
    "elk.layered.spacing.nodeNodeBetweenLayers": "80",
    "elk.layered.spacing.edgeNodeBetweenLayers": "24",
    "elk.spacing.nodeNode": "32",
    "elk.spacing.edgeNode": "20",
    "elk.spacing.edgeEdge": "12",
    "elk.padding": "[top=0,left=0,bottom=0,right=0]"
};

/**
 * ELK addresses an endpoint by port id, and a port id has to be unique in the whole graph.
 *
 * **The side is part of the key**, which is not belt-and-braces: a port id is unique per *side* of a
 * node and not across it, and the node where that bites is the commonest one in the product. "Read a
 * container" takes a `container` in and hands a `container` back out, so keying on the node and the
 * port alone declared two ELK ports called `<node>::container` — one on the west edge, one on the east
 * — and an edge pointing at that name landed on whichever ELK resolved first.
 *
 * What that looked like is worth writing down, because it does not look like a port-id problem: the
 * wire from the trigger arrived at the read node's **output** side, so a tidied graph showed mail
 * arriving into the box's right-hand edge next to `Text`, and ELK had moved the trigger down and out
 * of line to make room for a route nobody had asked for. Dragging the trigger cleared the stored route
 * and the wire snapped back, which reads as "the layout is flaky" rather than "the target was wrong".
 */
const portKey = (nodeId: string, side: "input" | "output", portId: string): string => `${nodeId}::${side}::${portId}`;

/** Whether a measured box has that port on that side. */
const has = (box: MeasuredNode | undefined, side: "input" | "output", portId: string): boolean =>
    (box?.ports ?? []).some((port) => port.side === side && port.id === portId);

/**
 * ELK, loaded the first time it is wanted and kept.
 *
 * The import is dynamic so the bundle that opens a workflow does not carry a graph-drawing library;
 * `vite-note-plugin.mjs` sets `base: "./"` precisely so a plugin's chunks resolve against the proxied
 * module URL, which is what makes a code-split plugin work from the asset proxy at all.
 */
type Elk = { layout(graph: ElkNode): Promise<ElkNode> };

let elkPromise: Promise<Elk> | undefined;

async function elk(): Promise<Elk> {
    elkPromise ??= import("elkjs/lib/elk.bundled.js").then((module) => {
        /*
         * `as unknown as` rather than a plain assertion, and it is the library's own typing that
         * forces it: `ELK.layout` is declared as returning `Omit<any, "children"> & { children?: any[] }`,
         * which TypeScript will not accept as `Promise<ElkNode>` — the `Omit<any, …>` has erased `id`,
         * so the two are held not to overlap. The runtime value is an `ElkNode`; only its declaration
         * has lost the fact.
         */
        const Constructor = module.default as unknown as new () => Elk;
        return new Constructor();
    });
    return elkPromise;
}

/** One node as ELK is given it: its measured size, or the fallback, and its measured ports fixed in place. */
function elkChild(nodeId: string, box: MeasuredNode | undefined): ElkNode {
    const width = box?.width && box.width > 0 ? box.width : fallbackWidth;
    const height = box?.height && box.height > 0 ? box.height : fallbackHeight;
    const ports = (box?.ports ?? []).map<ElkPort>((port) => ({
        id: portKey(nodeId, port.side, port.id),
        // The measured centre, as a zero-sized point: ELK places a port by its top-left and a
        // handle is a 10px dot, so handing it the dot's box would put every wire five pixels
        // above where it lands.
        x: port.x,
        y: port.y,
        width: 0,
        height: 0,
        properties: { "port.side": port.side === "input" ? "WEST" : "EAST" }
    }));
    return {
        id: nodeId,
        width,
        height,
        ...(ports.length > 0 && { ports }),
        layoutOptions: {
            // FIXED_POS only when the ports were actually measured. Declaring it for a node with
            // no ports makes ELK route every edge to the node's own corner, which is worse than
            // letting it choose.
            "elk.portConstraints": ports.length > 0 ? "FIXED_POS" : "FREE"
        }
    };
}

/** The graph's wires as ELK edges, each end on its measured port where there is one, between known nodes. */
function elkEdges(graph: WorkflowGraph, measured: Map<string, MeasuredNode>): ElkExtendedEdge[] {
    const known = new Set(graph.nodes.map((node) => node.id));
    return graph.edges
        .filter((edge) => known.has(edge.from) && known.has(edge.to) && edge.from !== edge.to)
        .map((edge) => {
            // An end resolves to a port only if a port of that id is on the side the wire leaves or
            // arrives at — an output for the source, an input for the target. A node with the same id
            // on both sides is ordinary, so "a port called `container`" is not a question with one
            // answer; falling back to the node when the side has none is what the layout already does
            // for a node it has no measurements for at all.
            const source = has(measured.get(edge.from), "output", edge.fromPort)
                ? portKey(edge.from, "output", edge.fromPort)
                : edge.from;
            const target = has(measured.get(edge.to), "input", edge.toPort)
                ? portKey(edge.to, "input", edge.toPort)
                : edge.to;
            return { id: edge.id, sources: [source], targets: [target] };
        });
}

/**
 * Lays the graph out, and says where every box and every bend goes.
 *
 * Throws only if ELK itself fails — the caller falls back to `layoutGraph`, which is the reason a
 * pure synchronous layout is still worth having in `container-model`.
 */
export async function elkLayout(
    graph: WorkflowGraph,
    measured: Map<string, MeasuredNode>,
    options: ElkLayoutOptions = {}
): Promise<LayoutResult> {
    const positions = new Map<string, { x: number; y: number }>();
    const routes = new Map<string, WorkflowWaypoint[]>();
    if (graph.nodes.length === 0) {
        return { positions, routes };
    }

    const children: ElkNode[] = graph.nodes.map((node) => elkChild(node.id, measured.get(node.id)));

    const edges = elkEdges(graph, measured);

    const laid = await (await elk()).layout({ id: "root", layoutOptions, children, edges });

    const origin = options.origin ?? { x: 0, y: 0 };
    for (const child of laid.children ?? []) {
        positions.set(child.id, {
            x: Math.round((child.x ?? 0) + origin.x),
            y: Math.round((child.y ?? 0) + origin.y)
        });
    }

    for (const edge of laid.edges ?? []) {
        const bends = (edge.sections ?? []).flatMap((section) => section.bendPoints ?? []);
        if (bends.length === 0) {
            continue;
        }
        routes.set(
            edge.id,
            bends
                .slice(0, 24)
                .map((point) => ({ x: Math.round(point.x + origin.x), y: Math.round(point.y + origin.y) }))
        );
    }

    return { positions, routes };
}
