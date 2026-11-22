import type { ContainerContext } from "@note/plugin-api";

/**
 * The canvas mounted for one container context, so that `reveal` can reach it (ADR 0059).
 *
 * The same seam as the document plugin's `lib/editors.ts`, keyed the same way — the shell builds one
 * `ContainerContext` per mounted instance and hands it to the view as a prop and to `reveal` as an
 * argument.
 */

export interface RevealableGraph {
    /**
     * Selects that step and brings the canvas to it.
     *
     * `false` when the step is not in the graph any more — deleted between the search and the click.
     */
    select(nodeId: string): boolean;
}

const graphs = new WeakMap<ContainerContext, RevealableGraph>();

/**
 * Makes a view's graph findable from its context, for reveal; the returned function forgets it again
 * — unless another graph has taken its place since.
 */
export function registerGraph(ctx: ContainerContext, graph: RevealableGraph): () => void {
    graphs.set(ctx, graph);
    return () => {
        if (graphs.get(ctx) === graph) {
            graphs.delete(ctx);
        }
    };
}

/** The graph a view has registered, if it has. */
export function graphFor(ctx: ContainerContext): RevealableGraph | undefined {
    return graphs.get(ctx);
}
