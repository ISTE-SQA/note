import type { ContainerContext } from "@note/plugin-api";

/**
 * The grid mounted for one container context, so that `reveal` can reach it (ADR 0059).
 *
 * The same seam the document plugin's `lib/editors.ts` is, for the same reason and with the same key:
 * `reveal` is a method on the container **type** and the thing that can scroll to a cell is the
 * **component**, and the `ContainerContext` is the one object the shell hands to both.
 *
 * A `WeakMap`, so a view torn down without its release running is collected with its context rather
 * than pinning a grid forever.
 */

export interface RevealableGrid {
    /**
     * Puts the caret in that cell with the match selected, and scrolls it into view.
     *
     * `false` when the cell has gone away underneath — a row deleted between the search and the click,
     * or a grid that has re-rendered smaller. The shell then opens the table in a tab, which is a
     * reasonable answer and the one every type gets for free.
     */
    select(range: { row: number; column: number; from: number; to: number }): boolean;
}

const grids = new WeakMap<ContainerContext, RevealableGrid>();

/**
 * Makes a view's grid findable from its context, for reveal; the returned function forgets it again
 * — unless another grid has taken its place since.
 */
export function registerGrid(ctx: ContainerContext, grid: RevealableGrid): () => void {
    grids.set(ctx, grid);
    return () => {
        if (grids.get(ctx) === grid) {
            grids.delete(ctx);
        }
    };
}

/** The grid a view has registered, if it has. */
export function gridFor(ctx: ContainerContext): RevealableGrid | undefined {
    return grids.get(ctx);
}
