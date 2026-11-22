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

/**
 * A selection asked for **before there was an editor to make it** (ADR 0028).
 *
 * Capture opens the page and then asks it to go to a block, and those two are not simultaneous: the
 * tab appears, the shell registers the instance, and CodeMirror is mounted after that. So the first
 * reveal after a capture always arrived early — the same ordering bug the nest fixture was built to
 * catch one level up, arriving again one level down, where nothing was watching for it.
 *
 * Keyed on the context, like the editor itself, and holding **one** span: a reader who clicks two
 * blocks of the same page before it has drawn means the second.
 */
const pending = new WeakMap<ContainerContext, { from: number; to: number }>();

/**
 * Makes a view's editor findable from its context, and applies a selection that was waiting for it;
 * the returned function forgets it again.
 */
export function registerEditor(ctx: ContainerContext, editor: RevealableEditor): () => void {
    editors.set(ctx, editor);
    const waiting = pending.get(ctx);
    if (waiting) {
        pending.delete(ctx);
        editor.select(waiting.from, waiting.to);
    }
    return () => {
        if (editors.get(ctx) === editor) {
            editors.delete(ctx);
        }
    };
}

/**
 * Selects a range now, or as soon as this view has an editor.
 *
 * Always "yes" from the caller's point of view, and deliberately: the two ways this does not end in a
 * scroll are a page that is still mounting — which is the common case and resolves itself — and a
 * rendering that has no editor at all, where the reader is on the right page and the alternative is
 * the shell opening the block in a **second** tab beside the one it just opened.
 */
export function selectWhenReady(ctx: ContainerContext, from: number, to: number): void {
    const editor = editors.get(ctx);
    if (editor) {
        editor.select(from, to);
        return;
    }
    pending.set(ctx, { from, to });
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
