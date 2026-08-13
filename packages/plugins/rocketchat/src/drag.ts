import { CONTAINER_DRAG_TYPE, decodeContainerDrag, encodeContainerDrag } from "@note/protocol";
import { encodeEmbed } from "@note/editor-model";
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";

/**
 * Dragging things out of a chat, and dropping things into one (ADR 0012).
 *
 * Both directions use the one shared flavour on `dataTransfer`, so a room dragged out of this rail
 * lands in the sidebar and in a document exactly as a row from the tree would, and a container
 * dragged from anywhere lands in the composer. Nothing here imports the shell — a plugin cannot — and
 * nothing here needs to know what will accept it.
 */

/**
 * Picking up a room or a message.
 *
 * `origin` is `tree`, because that is what this is: a container picked out of a listing, with no
 * second meaning attached. Everything a drag will say has to be said here — `dragstart` is the only
 * moment `dataTransfer` may be written, and it is synchronous, so this takes the id and the label it
 * needs as arguments rather than looking anything up.
 */
export function startChatDrag(event: DragEvent, containerId: string, label: string): void {
    if (!event.dataTransfer) {
        return;
    }
    // `all`, so the *target* decides what the drop means — a move in the tree, an embed in a
    // document, a reference with shift. A source that narrows this is a source deciding what other
    // people's drop zones are allowed to offer.
    event.dataTransfer.effectAllowed = "all";
    event.dataTransfer.setData(CONTAINER_DRAG_TYPE, encodeContainerDrag({ origin: "tree", containerId }));
    // Dropped outside the application — into a text field, another program — a room should still
    // produce its name rather than nothing.
    event.dataTransfer.setData("text/plain", label);
}

/**
 * Dropping a container into the message being composed.
 *
 * It becomes a **reference**, always, and never an embed. That is §7.7's rule and ADR 0012's reason:
 * a message is a record of what was said, and a record that re-renders somebody else's document every
 * time it is read is not a record — it is a window onto a thing that has since changed. The link
 * survives; what it points at is where the work continues.
 *
 * The insertion point is the drop point rather than the caret, because dragging something to a
 * particular word and having it land where the cursor happened to be is the small wrongness that
 * makes an editor feel untrustworthy.
 */
export function containerDrop(): Extension {
    return EditorView.domEventHandlers({
        dragover(event) {
            if (event.dataTransfer?.types.includes(CONTAINER_DRAG_TYPE)) {
                event.preventDefault();
                // `link`, because that is what the drop will produce, and the browser draws a
                // different badge for each effect.
                event.dataTransfer.dropEffect = "link";
                return true;
            }
            return false;
        },
        drop(event, view) {
            const data = event.dataTransfer?.getData(CONTAINER_DRAG_TYPE);
            const containerId = data ? decodeContainerDrag(data)?.containerId : undefined;
            if (!containerId) {
                return false;
            }
            event.preventDefault();
            const at = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
            const text = `${encodeEmbed({ containerId, mode: "link" })} `;
            view.dispatch({
                changes: { from: at, insert: text },
                selection: { anchor: at + text.length },
                scrollIntoView: true
            });
            view.focus();
            return true;
        }
    });
}
