import { ViewPlugin, type EditorView } from "@codemirror/view";

/**
 * Whether the last press on an editor was a finger.
 *
 * A selection made with a finger already has a menu: the system's, with its handles and its Cut, Copy,
 * Paste, Select all, Share and Translate — the one every text on the phone answers with, and the one
 * somebody's thumb expects. The editor's own right-click menu and the format bar over a selection are
 * for a mouse; drawn over a touch selection they covered the system's toolbar with a smaller copy of
 * half of it (reported 2026-09-25). So both ask this and stand aside for a finger. By the pointer
 * rather than by the phone shell, because a tablet with the desktop layout has the same finger.
 */
const touched = new WeakMap<EditorView, boolean>();

/** Records, per editor, whether each press was a finger — the input {@link touchedLast} answers from. */
export const touchTracker = ViewPlugin.define((view) => {
    const press = (event: PointerEvent) => touched.set(view, event.pointerType === "touch");
    view.dom.addEventListener("pointerdown", press, true);
    return { destroy: () => view.dom.removeEventListener("pointerdown", press, true) };
});

/** Whether the last press on this editor was a finger. Needs {@link touchTracker} installed; false otherwise. */
export function touchedLast(view: EditorView): boolean {
    return touched.get(view) === true;
}
