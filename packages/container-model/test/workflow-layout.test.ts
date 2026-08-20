import type { WorkflowGraph, WorkflowNode, WorkflowNodeTemplate } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { layoutGraph } from "../src/workflow-layout.js";
import { shapeOf, type NodeContext } from "../src/workflow-nodes.js";

/**
 * The automatic layout (ADR 0037).
 *
 * What is asserted here is what "tidy" actually means, because a layout is the one piece of this
 * codebase whose output nobody can check by reading it: **no two cards overlap**, and **every wire
 * points right**. Both are properties of the numbers rather than of the picture, which is why they
 * can be tested at all — a screenshot would only ever show that it looked fine on one graph.
 */

const port = (id: string, type: string, required = false) => ({ id, label: id, type, required });

const templates: WorkflowNodeTemplate[] = [
    {
        id: "trigger:mail.received",
        kind: "trigger",
        label: "Mail received",
        description: "",
        group: "Triggers",
        config: { trigger: "mail.received" },
        inputs: [],
        outputs: [
            port("container", "container"),
            port("subject", "text"),
            port("from", "text"),
            port("text", "text"),
            port("done", "control")
        ]
    },
    {
        id: "notify",
        kind: "notify",
        label: "Notify",
        description: "",
        group: "Steps",
        config: {},
        inputs: [port("title", "text"), port("body", "text"), port("after", "control")],
        outputs: [port("done", "control")],
        risk: "write"
    }
];

const ctx: NodeContext = { templates };

const node = (id: string, kind: WorkflowNode["kind"], config: Record<string, unknown> = {}): WorkflowNode => ({
    id,
    kind,
    x: 0,
    y: 0,
    config
});

const trigger = (id: string) => node(id, "trigger", { trigger: "mail.received" });

/** The card's box, as the layout itself measures it — width from the card, height from the ports. */
function box(graph: WorkflowGraph, id: string, at: { x: number; y: number }) {
    const found = graph.nodes.find((entry) => entry.id === id)!;
    const shape = shapeOf(found, ctx);
    return {
        left: at.x,
        right: at.x + 240,
        top: at.y,
        bottom: at.y + 94 + Math.max(shape.inputs.length, shape.outputs.length) * 22
    };
}

function overlaps(a: ReturnType<typeof box>, b: ReturnType<typeof box>): boolean {
    return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

describe("the automatic layout", () => {
    it("puts nothing on top of anything else, however the graph forks", () => {
        // One trigger feeding four steps, two of which feed a fifth: a fan-out and a fan-in, which is
        // where a naive "one row per node" layout starts stacking boxes.
        const graph: WorkflowGraph = {
            enabled: false,
            nodes: [
                trigger("t"),
                node("a", "notify"),
                node("b", "notify"),
                node("c", "notify"),
                node("d", "notify"),
                node("e", "notify")
            ],
            edges: [
                { id: "1", from: "t", fromPort: "subject", to: "a", toPort: "title" },
                { id: "2", from: "t", fromPort: "subject", to: "b", toPort: "title" },
                { id: "3", from: "t", fromPort: "subject", to: "c", toPort: "title" },
                { id: "4", from: "t", fromPort: "subject", to: "d", toPort: "title" },
                { id: "5", from: "a", fromPort: "done", to: "e", toPort: "after" },
                { id: "6", from: "b", fromPort: "done", to: "e", toPort: "after" }
            ]
        };

        const positions = layoutGraph(graph, ctx);
        expect(positions.size).toBe(6);

        const boxes = [...positions.entries()].map(([id, at]) => box(graph, id, at));
        for (let i = 0; i < boxes.length; i += 1) {
            for (let j = i + 1; j < boxes.length; j += 1) {
                expect(overlaps(boxes[i]!, boxes[j]!)).toBe(false);
            }
        }
    });

    it("puts every node to the right of everything that feeds it", () => {
        const graph: WorkflowGraph = {
            enabled: false,
            nodes: [trigger("t"), node("a", "notify"), node("b", "notify"), node("c", "notify")],
            edges: [
                { id: "1", from: "t", fromPort: "subject", to: "a", toPort: "title" },
                { id: "2", from: "a", fromPort: "done", to: "b", toPort: "after" },
                { id: "3", from: "b", fromPort: "done", to: "c", toPort: "after" },
                // The long wire: `t` also feeds `c`, three columns along. `c` must follow the
                // *furthest* thing that feeds it, not the nearest, or the wire from `b` would point
                // backwards.
                { id: "4", from: "t", fromPort: "subject", to: "c", toPort: "title" }
            ]
        };

        const positions = layoutGraph(graph, ctx);
        for (const edge of graph.edges) {
            expect(positions.get(edge.from)!.x).toBeLessThan(positions.get(edge.to)!.x);
        }
    });

    it("leaves a graph with no wires in one column rather than in one place", () => {
        const graph: WorkflowGraph = {
            enabled: false,
            nodes: [node("a", "notify"), node("b", "notify"), node("c", "notify")],
            edges: []
        };
        const positions = layoutGraph(graph, ctx);
        expect(new Set([...positions.values()].map((at) => at.x)).size).toBe(1);
        expect(new Set([...positions.values()].map((at) => at.y)).size).toBe(3);
    });

    it("lays out a graph whose wires make a loop rather than running forever", () => {
        // The canvas refuses to draw one and the planner calls it fatal, so this can only arrive from
        // a document written by something else — and it still has to open.
        const graph: WorkflowGraph = {
            enabled: false,
            nodes: [node("a", "notify"), node("b", "notify")],
            edges: [
                { id: "1", from: "a", fromPort: "done", to: "b", toPort: "after" },
                { id: "2", from: "b", fromPort: "done", to: "a", toPort: "after" }
            ]
        };
        expect(layoutGraph(graph, ctx).size).toBe(2);
    });

    it("is stable: laying out twice gives the same answer", () => {
        const graph: WorkflowGraph = {
            enabled: false,
            nodes: [trigger("t"), node("a", "notify"), node("b", "notify")],
            edges: [
                { id: "1", from: "t", fromPort: "subject", to: "a", toPort: "title" },
                { id: "2", from: "t", fromPort: "from", to: "b", toPort: "title" }
            ]
        };
        const first = layoutGraph(graph, ctx);
        const moved: WorkflowGraph = {
            ...graph,
            nodes: graph.nodes.map((entry) => ({ ...entry, ...first.get(entry.id)! }))
        };
        expect([...layoutGraph(moved, ctx).entries()]).toEqual([...first.entries()]);
    });
});
