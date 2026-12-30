import { flowEdges, flowNodes, keepCanvasState } from "../src/lib/canvas.js";
import type { WorkflowEdge, WorkflowGraph, WorkflowNode } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * The mapping both canvases draw from (`lib/canvas.ts`).
 *
 * It is tested because it is now shared: the editor and the export projection hand vue-flow the same
 * nodes and edges, and the only way a PDF of a pipeline can disagree with the pipeline on screen is
 * if one of them computes a label, a port or a dash differently. These are the four things that would
 * show up in a file somebody had already sent.
 */

function node(partial: Partial<WorkflowNode> & { id: string; kind: WorkflowNode["kind"] }): WorkflowNode {
    return { x: 0, y: 0, config: {}, ...partial };
}

function graphOf(nodes: WorkflowNode[], edges: WorkflowEdge[] = []): WorkflowGraph {
    return { nodes, edges, enabled: false } as unknown as WorkflowGraph;
}

const noCatalogue = { templates: [], containerTypes: [] };

describe("the canvas mapping", () => {
    it("gives a step with no name of its own the label the canvas shows", () => {
        const [card] = flowNodes(
            graphOf([node({ id: "n1", kind: "branch", config: { condition: "a == 1" } })]),
            noCatalogue
        );

        // Whatever `defaultLabel` decides, both canvases decide it: what is pinned here is that the
        // box is never drawn nameless, which is what a private copy of this got wrong.
        expect(card!.data.label).toBeTruthy();
        expect(card!.data.detail).toBe("a == 1");
        expect(card!.position).toEqual({ x: 0, y: 0 });
    });

    it("draws a control wire dashed and a value wire solid", () => {
        const edges = flowEdges(
            graphOf([node({ id: "a", kind: "transform" }), node({ id: "b", kind: "notify" })], [
                { id: "e1", from: "a", fromPort: "done", to: "b", toPort: "after" },
                { id: "e2", from: "a", fromPort: "value", to: "b", toPort: "title" }
            ] as unknown as WorkflowEdge[])
        );

        expect(edges[0]!.class).toBe("workflow-edge-control");
        expect(edges[0]!.data.control).toBe(true);
        expect(edges[1]!.class).toBe("workflow-edge-data");
        expect(edges[1]!.data.control).toBe(false);
    });

    it("stars an input that a wire answers, and drops the handle of one the configuration answers", () => {
        const graph = graphOf(
            [
                node({ id: "a", kind: "transform" }),
                node({ id: "b", kind: "notify", config: { bindings: { title: "Tomorrow" } } })
            ],
            [{ id: "e1", from: "a", fromPort: "value", to: "b", toPort: "body" }] as unknown as WorkflowEdge[]
        );

        const card = flowNodes(graph, noCatalogue).find((entry) => entry.id === "b")!;

        expect(card.data.answered).toContain("body");
        expect(card.data.answered).toContain("title");
        // Answered by the node's own configuration and by no wire: the row stays, the dot goes, so a
        // second answer to a question that has one cannot be drawn.
        expect(card.data.fixed).toContain("title");
        expect(card.data.fixed).not.toContain("body");
    });

    it("carries a wire's bends, and offers no route or selection when nobody passed one", () => {
        const waypoints = [{ x: 10, y: 20 }];
        const [wire] = flowEdges(
            graphOf([node({ id: "a", kind: "transform" }), node({ id: "b", kind: "notify" })], [
                { id: "e1", from: "a", fromPort: "value", to: "b", toPort: "title", waypoints }
            ] as unknown as WorkflowEdge[])
        );

        expect(wire!.data.waypoints).toEqual(waypoints);
        // An export passes neither, which is what makes its wires unroutable and unselectable — the
        // component reaches for `data.route` and `data.select` and finds nothing.
        expect(wire!.data.route).toBeUndefined();
        expect(wire!.data.select).toBeUndefined();
        expect(wire!.selected).toBe(false);
    });

    it("keeps what the library measured and selected, and nothing else, when the graph changes", () => {
        const [before] = flowNodes(graphOf([node({ id: "a", kind: "transform" })]), noCatalogue);
        const held = {
            ...before!,
            position: { x: 999, y: 999 },
            measured: { width: 240, height: 120 },
            selected: true,
            dragging: true
        };
        const next = flowNodes(
            graphOf([node({ id: "a", kind: "transform", x: 40, y: 50 }), node({ id: "b", kind: "notify" })]),
            noCatalogue
        );

        const [a, b] = keepCanvasState(next, (id) => (id === "a" ? held : undefined));

        // Without the size the library forgets the box's handles, and every wire on it blinks.
        expect(a!.measured).toEqual({ width: 240, height: 120 });
        expect(a!.selected).toBe(true);
        // The document says where a box is; a position the canvas still holds must not win over it.
        expect(a!.position).toEqual({ x: 40, y: 50 });
        expect(a).not.toHaveProperty("dragging");
        // A box nobody has drawn yet is handed over as the projection made it.
        expect(b).toEqual(next[1]);
    });
});
