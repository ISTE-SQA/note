import type { WorkflowGraph, WorkflowNode } from "@note/protocol";
import { defaultLabel, templateKeyOf, type NodeContext } from "./workflow-nodes.js";

/**
 * A workflow as prose (Note.md §5, ADR 0036).
 *
 * Every container type owes a text projection, and a graph's is not obvious: the thing on the screen
 * is boxes and wires, and the honest question is what a *reader* — the search index, the assistant,
 * an export — is looking for when they go looking for a workflow.
 *
 * The answer this settles on is **what it does, step by step, in the order it runs**. Searching for
 * "the workflow that files mail into the daily note" should find it, so the trigger, the operations
 * and the prompts are all in the text. The wires are written as "after" clauses rather than as a list
 * of edges, because "created a document, then wrote the summary into it" is a sentence and
 * `edge-7: node-3.container → node-9.containerId` is not.
 *
 * Positions are deliberately absent. Where a box sits on the canvas is layout, and putting it in the
 * index would mean dragging a node re-indexes the container with different text and the same meaning.
 */

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** Anything worth quoting from a node's configuration, as one short clause. */
/**
 * The one line a node carries that somebody wrote — the prompt, the task, the condition, the
 * expression, the question.
 *
 * Exported because it is also what `Ctrl+F` inside a workflow searches (ADR 0059). A graph's words are
 * spread across `config` under a different key per kind, and the alternative to naming them once here
 * is a second switch in the plugin that drifts from this one the first time a kind gains a field.
 */
export function nodeDetail(node: WorkflowNode): string {
    switch (node.kind) {
        case "trigger":
            return str(node.config.trigger);
        case "operate":
            return str(node.config.operation);
        case "analyze":
            return str(node.config.prompt);
        // The task, which is the most searchable sentence in a graph that has one: what an agent step
        // does is written in prose and nowhere else (ADR 0055).
        case "agent":
            return str(node.config.task);
        // The type rather than the title — the title is already the node's label (ADR 0056).
        case "container":
            return str(node.config.containerType);
        case "branch":
            return str(node.config.condition);
        case "transform":
            return str(node.config.expression);
        case "ask":
            return str(node.config.question);
        case "notify":
            return str(node.config.title);
        default:
            return "";
    }
}

export function graphToText(graph: WorkflowGraph, ctx: NodeContext): string {
    if (graph.nodes.length === 0) {
        return "An empty workflow.";
    }

    const labels = new Map(graph.nodes.map((node) => [node.id, node.label || defaultLabel(node, ctx)]));
    const lines: string[] = [graph.enabled ? "This workflow is on." : "This workflow is off."];

    for (const node of graph.nodes) {
        const label = labels.get(node.id)!;
        const detail = nodeDetail(node).replace(/\s+/g, " ").trim();
        const sources = graph.edges
            .filter((edge) => edge.to === node.id)
            .map((edge) => labels.get(edge.from))
            .filter((name, index, all): name is string => Boolean(name) && all.indexOf(name) === index);

        const after = sources.length > 0 ? `, after ${sources.join(" and ")}` : "";
        lines.push(`- ${label}${detail ? `: ${detail.slice(0, 300)}` : ""}${after}`);
    }

    return lines.join("\n");
}

/** The picker keys a graph uses, for a caller that wants to know what a workflow depends on. */
export function templatesUsed(graph: WorkflowGraph): string[] {
    return [...new Set(graph.nodes.map((node) => templateKeyOf(node)))].sort();
}
