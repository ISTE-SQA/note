import type { ContainerContext } from "@note/plugin-api";

/**
 * The shelf mounted for one container context, so that `reveal` can reach it (ADR 0059).
 *
 * The same seam as the document plugin's `lib/editors.ts`, keyed the same way. A library needs one
 * for a reason the other types do not have: the list is **already filtered** by the box above it, so
 * a row somebody found with `Ctrl+F` may not be on screen at all — and only the view knows whether it
 * is, because only the view holds the filter.
 */

export interface RevealableShelf {
    /**
     * Selects that source, clearing the shelf's own filter if it is what is hiding it.
     *
     * `false` when the source is not in this library — a hit from some other panel — which sends the
     * shell off to open it in a tab, the answer every type gets for free.
     */
    show(sourceId: string): boolean;
}

const shelves = new WeakMap<ContainerContext, RevealableShelf>();

/**
 * Makes a view's shelf findable from its context; the returned function forgets it again
 * — unless another has taken its place since.
 */
export function registerShelf(ctx: ContainerContext, shelf: RevealableShelf): () => void {
    shelves.set(ctx, shelf);
    return () => {
        if (shelves.get(ctx) === shelf) {
            shelves.delete(ctx);
        }
    };
}

/** The shelf a view has registered, if it has. */
export function shelfFor(ctx: ContainerContext): RevealableShelf | undefined {
    return shelves.get(ctx);
}
