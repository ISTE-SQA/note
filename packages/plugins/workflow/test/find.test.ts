import { findInGraph, isNodeLocator } from "../src/lib/find.js";
import type { WorkflowGraph, WorkflowNode } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * `Ctrl+F` inside a graph (ADR 0059).
 *
 * A workflow's words are one line per step, under a different `config` key per kind. What is tested
 * here is that all of them are reachable and that a hit names the **step** — a canvas of thirty boxes
 * is something you pan around, and "this workflow matched" is not somewhere to go.
 */

function node(partial: Partial<WorkflowNode> & { id: string; kind: WorkflowNode["kind"] }): WorkflowNode {
    return { x: 0, y: 0, config: {}, ...partial };
}

function graphOf(nodes: WorkflowNode[]): WorkflowGraph {
    return { nodes, edges: [], enabled: false } as unknown as WorkflowGraph;
}

const container = { id: "w1", type: "workflow", icon: null };

function hits(nodes: WorkflowNode[], query: string) {
    return [...findInGraph(graphOf(nodes), query, container)];
}

describe("finding inside a workflow", () => {
    it("finds the prose an agent step was given, which is written nowhere else", () => {
        const found = hits(
            [node({ id: "n1", kind: "agent", label: "Triage", config: { task: "Summarise the rollback thread" } })],
            "rollback"
        );

        expect(found).toHaveLength(1);
        expect(found[0]!.title).toBe("Triage");
        expect(found[0]!.snippet).toBe("Summarise the <mark>rollback</mark> thread");
        expect(found[0]!.locator).toEqual({ nodeId: "n1" });
    });

    it("reaches each kind's own field", () => {
        const found = hits(
            [
                node({ id: "a", kind: "analyze", config: { prompt: "urgent?" } }),
                node({ id: "b", kind: "branch", config: { condition: "urgent === true" } }),
                node({ id: "c", kind: "ask", config: { question: "Is this urgent?" } }),
                node({ id: "d", kind: "transform", config: { expression: "urgent ? 1 : 0" } })
            ],
            "urgent"
        );

        expect(found.map((hit) => (hit.locator as { nodeId: string }).nodeId)).toEqual(["a", "b", "c", "d"]);
    });

    it("finds a step by the name somebody gave it", () => {
        const found = hits([node({ id: "n1", kind: "notify", label: "Tell Anna" })], "anna");

        expect(found[0]!.snippet).toBe("Tell <mark>Anna</mark>");
    });

    it("falls back to the kind's own word when a step has no label", () => {
        // No catalogue is fetched here — a plugin searching its own document has not got one — so the
        // generated label is the one the picker uses for that kind.
        const found = hits([node({ id: "n1", kind: "branch", config: { condition: "size > 10" } })], "size");

        expect(found[0]!.title).toBe("Branch");
    });

    it("keeps a label and a detail as two hits rather than one invented sentence", () => {
        const found = hits(
            [
                node({
                    id: "n1",
                    kind: "analyze",
                    label: "Check the deploy",
                    config: { prompt: "did the deploy fail?" }
                })
            ],
            "deploy"
        );

        // Both matched, both are quoted from the field they are in, and both go to the same step.
        expect(found).toHaveLength(2);
        expect(found.map((hit) => hit.snippet)).toEqual([
            "Check the <mark>deploy</mark>",
            "did the <mark>deploy</mark> fail?"
        ]);
        expect(new Set(found.map((hit) => hit.id)).size).toBe(2);
    });

    it("has nothing to say about a step whose words do not match, or an empty query", () => {
        expect(hits([node({ id: "n1", kind: "trigger", config: { trigger: "manual" } })], "schedule")).toEqual([]);
        expect(hits([node({ id: "n1", kind: "trigger", config: { trigger: "manual" } })], "")).toEqual([]);
    });

    it("recognises its own locator and nothing else", () => {
        expect(isNodeLocator({ nodeId: "n1" })).toBe(true);
        expect(isNodeLocator({ elementId: "e1" })).toBe(false);
        expect(isNodeLocator(undefined)).toBe(false);
    });
});
