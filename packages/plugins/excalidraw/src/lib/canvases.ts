import type { ContainerContext } from "@note/plugin-api";

/**
 * The canvas mounted for one container context, so that `reveal` can reach it (ADR 0059).
 *
 * The same seam as the document plugin's `lib/editors.ts` and the table's `lib/grids.ts`, keyed the
 * same way: the shell builds one `ContainerContext` per mounted instance and hands it to the view as
 * a prop and to `reveal` as an argument.
 */

export interface RevealableCanvas {
    /**
     * Scrolls the canvas to that element and selects it.
     *
     * `false` when the element is not in the scene any more, or when this rendering has no editor —
     * an embedded drawing is a picture (`DrawingPreview`), and there is nothing there to scroll.
     */
    select(elementId: string): boolean;
}

const canvases = new WeakMap<ContainerContext, RevealableCanvas>();

/**
 * Makes a view's canvas findable from its context; the returned function forgets it again
 * — unless another has taken its place since.
 */
export function registerCanvas(ctx: ContainerContext, canvas: RevealableCanvas): () => void {
    canvases.set(ctx, canvas);
    return () => {
        if (canvases.get(ctx) === canvas) {
            canvases.delete(ctx);
        }
    };
}

/** The canvas a view has registered, if it has. */
export function canvasFor(ctx: ContainerContext): RevealableCanvas | undefined {
    return canvases.get(ctx);
}
