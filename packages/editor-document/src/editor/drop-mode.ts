import type { EmbedMode } from "@note/editor-model";
import { BLOCK_DRAG_TYPE } from "@note/protocol";

/**
 * What a container dropped into text becomes: an **embed** (the container drawn where it lands) or a
 * **reference** (a badge naming it, in the sentence). One rule for every surface, so the pointer and
 * the drop never disagree.
 *
 * - **The host says what a plain drop means.** A page and a table cell reference by default
 *   (reported 2026-11-24: dragging something into a document should leave a reference, and embed only
 *   with shift) — a page is mostly prose, and a badge is the small, undoable version of "put this
 *   here". A chat or mail **composer** embeds by default, because what a composer embeds is what goes
 *   out with the message (an attachment, an export) and a reference there leaves the recipient only a
 *   name.
 * - **Shift asks for the other one**, whichever that is.
 * - **A block that is being moved stays what it is.** A card carried out of a page into the table
 *   below it is a move, and a move that turned the card into a badge would be a different edit. It is
 *   recognised by {@link BLOCK_DRAG_TYPE}, which, unlike the payload, is legible during `dragover`.
 */
export function dropModeOf(event: DragEvent, prefer: EmbedMode = "embed"): EmbedMode {
    const plain: EmbedMode = event.dataTransfer?.types.includes(BLOCK_DRAG_TYPE) ? "embed" : prefer;
    if (!event.shiftKey) {
        return plain;
    }
    return plain === "embed" ? "link" : "embed";
}

/** The `dropEffect` that shows {@link dropModeOf}'s answer on the cursor: the browser badges `link` differently. */
export function dropEffectFor(mode: EmbedMode): "link" | "copy" {
    return mode === "link" ? "link" : "copy";
}
