import { CONTAINER_DRAG_TYPE, encodeContainerDrag } from "@note/protocol";
import { containerFromDrag, isFileDrag } from "@note/editor-document";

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

/** What takes a drop on a surface of this plugin: the box the message is written in, or what holds it. */
export interface DropTaker {
    accept(containerId: string, mode: "embed" | "link"): Promise<void>;
    acceptFiles(files: File[]): Promise<void>;
}

/**
 * A drop on a room's surface — the pane, the room, the thread panel, a draft — handed to the message
 * being written there: files from the desktop at its end, a container from the sidebar as an embed
 * (shift: a reference). Left alone when an inner handler took it, or when `files` is false and the
 * surface takes only containers.
 */
export async function dropInto(event: DragEvent, taker: DropTaker | null | undefined, files = true): Promise<void> {
    if (event.defaultPrevented) {
        return;
    }
    if (files && isFileDrag(event)) {
        // Read now: `dataTransfer` is unreadable once the handler has returned.
        const dropped = [...(event.dataTransfer?.files ?? [])];
        event.preventDefault();
        await taker?.acceptFiles(dropped);
        return;
    }
    const dropped = containerFromDrag(event);
    if (!dropped) {
        return;
    }
    event.preventDefault();
    await taker?.accept(dropped.containerId, dropped.mode);
}
