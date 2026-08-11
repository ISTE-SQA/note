import { syntaxTree } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/**
 * Ticking a checkbox.
 *
 * The rendered checkbox is a widget standing in for `[ ]` in the source, so clicking it cannot toggle
 * a piece of view state — there is none. It edits the document, exactly as typing an `x` between the
 * brackets would, which is what makes the change sync, undo and persist like every other edit.
 */
export function toggleTask(): Extension {
    return EditorView.domEventHandlers({
        mousedown(event, view) {
            const target = event.target;
            if (!(target instanceof HTMLInputElement) || !target.classList.contains("cm-note-task")) {
                return false;
            }
            // `posAtDOM` lands on the widget's replaced range, not inside a real node, so the marker
            // is looked up by walking the line rather than by resolving the position.
            const range = findMarkerOnLine(view, view.posAtDOM(target));
            if (!range) {
                return false;
            }

            const current = view.state.doc.sliceString(range.from, range.to);
            view.dispatch({
                changes: { from: range.from, to: range.to, insert: current.includes(" ") ? "[x]" : "[ ]" }
            });
            event.preventDefault();
            return true;
        }
    });
}

function findMarkerOnLine(view: EditorView, pos: number): { from: number; to: number } | null {
    const line = view.state.doc.lineAt(pos);
    let found: { from: number; to: number } | null = null;
    syntaxTree(view.state).iterate({
        from: line.from,
        to: line.to,
        enter: (node) => {
            if (node.name === "TaskMarker" && !found) {
                found = { from: node.from, to: node.to };
            }
        }
    });
    return found;
}
