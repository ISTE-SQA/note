import { type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { FRAGMENT_MIME, createFragment, fragmentFlavours, readFragment } from "@note/editor-model";

/**
 * Copy/paste fidelity, which `Note.md` §7.1 makes a first-class requirement and `PLAN.md` calls the
 * thing most likely to be quietly broken later.
 *
 * Storing markdown source (ADR 0001) turns most of this into arithmetic on offsets: the canonical
 * `application/x-note-fragment` payload is the selected substring, `text/plain` is the same substring
 * unmodified, and `text/html` is that substring rendered — so a paste back into Note is byte-exact
 * and a paste into anything else is as good as our HTML renderer.
 *
 * The direction that needs real work is inbound, and it lives in `@note/editor-model`: `readFragment`
 * prefers our own flavour, falls back to converting `text/html`, and only then takes `text/plain`.
 */
export function clipboard(): Extension {
    return EditorView.domEventHandlers({
        copy(event, view) {
            return writeSelection(event, view, false);
        },
        cut(event, view) {
            return writeSelection(event, view, true);
        },
        paste(event, view) {
            const data = event.clipboardData;
            if (!data) {
                return false;
            }
            const flavours: Record<string, string> = {};
            for (const type of [FRAGMENT_MIME, "text/html", "text/plain"]) {
                const value = data.getData(type);
                if (value) {
                    flavours[type] = value;
                }
            }
            const source = readFragment(flavours);
            if (source === null) {
                return false;
            }
            event.preventDefault();
            view.dispatch(
                view.state.replaceSelection(source),
                // A paste is one undo step even though it may be a page of text.
                { scrollIntoView: true }
            );
            return true;
        }
    });
}

function writeSelection(event: ClipboardEvent, view: EditorView, cut: boolean): boolean {
    const data = event.clipboardData;
    const { state } = view;
    if (!data || state.selection.main.empty) {
        return false;
    }

    // Multiple selection ranges join with newlines, which is what CodeMirror's own clipboard does and
    // what the markdown means when the ranges were whole lines.
    const source = state.selection.ranges
        .filter((range) => !range.empty)
        .map((range) => state.doc.sliceString(range.from, range.to))
        .join("\n");

    const flavours = fragmentFlavours(createFragment(source));
    for (const [type, value] of Object.entries(flavours)) {
        data.setData(type, value);
    }
    event.preventDefault();

    if (cut) {
        view.dispatch(state.replaceSelection(""));
    }
    return true;
}
