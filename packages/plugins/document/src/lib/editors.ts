import type { ContainerContext } from "@note/plugin-api";

/**
 * The editor mounted for one container context, so that `reveal` can reach it (ADR 0059).
 *
 * `reveal` is a method on the **container type**, and the thing that can actually scroll to an offset
 * is the **component** — two objects that never meet. The seam between them is this map, and the key
 * is the `ContainerContext` itself: the shell builds exactly one per mounted instance and hands the
 * same object to `DocumentView` as a prop and to `reveal` as an argument, so it identifies the view
 * without anything having to invent a key out of a container id and a pane.
 *
 * A `WeakMap`, so a view that is torn down without its release running — a plugin that threw during
 * unmount — is still collected with its context rather than pinning an editor forever.
 */

export interface RevealableEditor {
    /** Selects the range and scrolls to it. `false` when the editor has gone away underneath. */
    select(from: number, to: number): boolean;
}

const editors = new WeakMap<ContainerContext, RevealableEditor>();

export function registerEditor(ctx: ContainerContext, editor: RevealableEditor): () => void {
    editors.set(ctx, editor);
    return () => {
        if (editors.get(ctx) === editor) {
            editors.delete(ctx);
        }
    };
}

/**
 * The editor for this view, or nothing.
 *
 * Nothing is the normal answer in two cases that are not faults: an **embedded** or **sidebar**
 * document has no editor at all — it is rendered markdown, and editing one means opening it — and a
 * document being read without edit permission is the same. The caller falls back to opening the
 * container in a tab, which is the right answer for both.
 */
export function editorFor(ctx: ContainerContext): RevealableEditor | undefined {
    return editors.get(ctx);
}
