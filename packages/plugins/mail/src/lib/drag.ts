import { CONTAINER_DRAG_TYPE, encodeContainerDrag } from "@note/protocol";

/**
 * Picking up a mail (ADR 0012).
 *
 * A thread in a folder's list and a message in a thread are containers like any other, so they are
 * dragged the same way a row in the sidebar or a block in a document is: the payload goes into
 * `dataTransfer` under the one shared flavour, and the shell's window-level `dragstart` listener
 * notices it and tells the drop targets what is coming. Nothing here imports the shell — a plugin
 * cannot — and nothing here needs to know what will accept it.
 *
 * `origin` is `tree` because that is what this is: a container picked out of a listing, with no
 * second meaning attached. It is **not** `block`, which is reserved for a range inside a document
 * that its own editor may reorder, and a mail is not that.
 *
 * ## Everything a drag will say has to be said here
 *
 * `dragstart` is the only moment `dataTransfer` may be written, and it is synchronous. A payload
 * assembled one `await` later arrives after every target has already decided the drag is carrying
 * nothing — so this takes the id and the label it needs as arguments rather than looking anything up.
 */
export function startMailDrag(event: DragEvent, containerId: string, label: string): void {
    if (!event.dataTransfer) {
        return;
    }
    // `all`, so that the *target* decides what the drop means — a move in the tree, an embed in a
    // document, a reference with shift. A source that narrows this is a source deciding what other
    // people's drop zones are allowed to offer.
    event.dataTransfer.effectAllowed = "all";
    event.dataTransfer.setData(CONTAINER_DRAG_TYPE, encodeContainerDrag({ origin: "tree", containerId }));
    // Dropped outside the application — into a text field, another program — a mail should still
    // produce its subject rather than nothing.
    event.dataTransfer.setData("text/plain", label);
}
