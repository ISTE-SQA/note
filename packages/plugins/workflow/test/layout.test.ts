import { describe, expect, it } from "vitest";
import { elkLayout, type MeasuredNode } from "../src/lib/layout";
import type { WorkflowGraph } from "@note/protocol";

/**
 * The automatic layout, against the real ELK.
 *
 * Running the actual library rather than a stand-in is the whole point: what is being checked is what
 * ELK does with the graph this code builds for it, and a fake would only re-state the code's own
 * assumptions back at it. It is a Node-side dynamic import of the same bundle the browser loads, and
 * a layout of four boxes takes a few milliseconds.
 */

const box = (id: string, ports: MeasuredNode["ports"]): MeasuredNode => ({ id, width: 240, height: 200, ports });

const port = (id: string, side: "input" | "output", y: number) => ({ id, side, x: side === "input" ? 0 : 240, y });

/**
 * A trigger and a read step — the smallest graph that has the collision in it.
 *
 * "Read a container" is the node that makes a port id ambiguous: it takes a `container` **in** and
 * hands a `container` back **out**. Nothing about that is unusual, and a layout that addresses a port
 * by name alone has two answers to "which one".
 */
function readGraph(): { graph: WorkflowGraph; measured: Map<string, MeasuredNode> } {
    const graph: WorkflowGraph = {
        enabled: false,
        nodes: [
            { id: "trigger", kind: "trigger", x: 0, y: 0, config: {} },
            { id: "read", kind: "read", x: 0, y: 0, config: {} }
        ],
        edges: [{ id: "wire", from: "trigger", fromPort: "container", to: "read", toPort: "container" }]
    };
    const measured = new Map<string, MeasuredNode>([
        ["trigger", box("trigger", [port("container", "output", 60), port("done", "output", 90)])],
        [
            "read",
            box("read", [
                port("container", "input", 60),
                port("after", "input", 90),
                port("text", "output", 60),
                port("container", "output", 120),
                port("done", "output", 150)
            ])
        ]
    ]);
    return { graph, measured };
}

describe("elkLayout", () => {
    it("joins a wire to the input side of a node that has the same port id on both", async () => {
        const { graph, measured } = readGraph();

        const laid = await elkLayout(graph, measured);

        const trigger = laid.positions.get("trigger")!;
        const read = laid.positions.get("read")!;
        // Left to right, in that order — and the two `container` dots level, which is what ELK does
        // with a wire it can draw straight. Keyed on the port name alone the wire pointed at the read
        // node's *output* dot instead: ELK put the trigger 175px lower and routed the line round the
        // outside of the box to arrive on its right-hand edge.
        expect(read.x).toBeGreaterThan(trigger.x);
        expect(trigger.y + 60).toBe(read.y + 60);
        expect(laid.routes.get("wire") ?? []).toEqual([]);
    });

    it("falls back to the node when a wire names a port that is not on that side", async () => {
        const { graph, measured } = readGraph();
        graph.edges = [{ id: "wire", from: "trigger", fromPort: "container", to: "read", toPort: "text" }];

        const laid = await elkLayout(graph, measured);

        // `text` is an output of the read node, so there is no input to land on and the node itself is
        // the endpoint. It still lays out; it simply cannot promise where the line arrives.
        expect(laid.positions.get("read")!.x).toBeGreaterThan(laid.positions.get("trigger")!.x);
    });

    it("says nothing about a graph with no nodes", async () => {
        const laid = await elkLayout({ nodes: [], edges: [], enabled: false }, new Map());

        expect(laid.positions.size).toBe(0);
        expect(laid.routes.size).toBe(0);
    });
});
