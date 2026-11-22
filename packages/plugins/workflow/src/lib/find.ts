import { defaultLabel, nodeDetail } from "@note/container-model";
import type { WorkflowGraph } from "@note/protocol";
import { snippetAround } from "@note/ui/lib/snippet";
import type { ContainerContext, ContainerSearchHit, ContainerSearchRequest } from "@note/plugin-api";

/**
 * Finding inside a graph (ADR 0059).
 *
 * A workflow's words are not in a body — they are one line per step, spread across `config` under a
 * different key per kind: a prompt on an `analyze`, a task on an `agent`, a condition on a `branch`.
 * `graphToText` already had to name them all in one place; this searches the same set, so a graph the
 * agent can read is a graph `Ctrl+F` can find things in.
 *
 * The platform's index holds one row per container, so without this a search inside a workflow of
 * thirty steps answers "this workflow matched", which on a canvas you have to pan around is not an
 * answer at all.
 */

/** Which step a hit is on. Handed back to `reveal` untouched. */
export interface NodeLocator {
    nodeId: string;
}

/** Whether a locator names a step of the graph. */
export function isNodeLocator(locator: unknown): locator is NodeLocator {
    return typeof (locator as NodeLocator | undefined)?.nodeId === "string";
}

/**
 * Every occurrence of `query` in the graph, step by step, in the graph's own order.
 *
 * Two fields per step and they are searched separately rather than joined: a step's **label** is what
 * it is called and its **detail** is what it says, and a snippet built from the two concatenated
 * would quote a sentence nobody wrote.
 *
 * The title is always the step's name, because that is the handle a reader has on a canvas — the
 * person's own label where there is one, and the generated one where there is not. Generated without
 * the installed templates: this runs in a plugin that has not fetched the catalogue, and the fallback
 * per kind (`Operation`, `Agent`, `Branch`) is the same word the picker uses.
 */
export function* findInGraph(
    graph: WorkflowGraph,
    query: string,
    container: { id: string; type: string; icon?: string | null }
): Generator<ContainerSearchHit> {
    const needle = query.toLowerCase();
    if (needle === "") {
        return;
    }
    for (const node of graph.nodes) {
        const label = node.label || defaultLabel(node, { templates: [] });
        const detail = nodeDetail(node);
        for (const [field, text] of [
            ["label", label],
            ["detail", detail]
        ] as const) {
            const haystack = text.toLowerCase();
            let at = haystack.indexOf(needle);
            while (at !== -1) {
                const to = at + needle.length;
                yield {
                    id: `${container.id}#${node.id}#${field}#${at}`,
                    containerId: container.id,
                    type: container.type,
                    title: label,
                    icon: container.icon ?? null,
                    snippet: snippetAround(text, at, to),
                    locator: { nodeId: node.id } satisfies NodeLocator
                };
                at = haystack.indexOf(needle, to);
            }
        }
    }
}

/** The provider, given something that can read the graph as it stands. */
export async function* searchWorkflow(
    ctx: ContainerContext,
    request: ContainerSearchRequest,
    readGraph: () => Promise<WorkflowGraph>
): AsyncGenerator<ContainerSearchHit> {
    const graph = await readGraph();
    if (request.signal.aborted) {
        return;
    }
    yield* findInGraph(graph, request.query, {
        id: ctx.containerId,
        type: ctx.container.value.type,
        icon: ctx.container.value.icon
    });
}
