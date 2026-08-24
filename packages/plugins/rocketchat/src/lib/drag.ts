import { CONTAINER_DRAG_TYPE, encodeContainerDrag } from "@note/protocol";

/**
 * Dragging a room or a message out of the chat (ADR 0012).
 *
 * Only the outbound half lives here now. Dropping a container *into* the composer is the editor's
 * (`@note/editor-document`'s `containerDrop`), which is what makes a chat message able to carry an
 * embed rather than only a reference — see `Composer.vue`.
 *
 * The one shared flavour on `dataTransfer` is what makes a room dragged out of this rail land in the
 * sidebar and in a document exactly as a row from the tree would. Nothing here imports the shell — a
 * plugin cannot — and nothing here needs to know what will accept it.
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
