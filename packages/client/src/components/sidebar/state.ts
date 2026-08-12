import { ref } from "vue";

/**
 * The sidebar's own ephemeral state: what is being dragged, and which row should open its rename
 * editor next. Neither belongs in the container store — nothing outside the tree cares, and both are
 * gone on reload — but both are shared between sibling rows, so a module singleton it is.
 */

/** Where a drop would put the dragged container relative to the row under the pointer. */
export type DropPosition = "before" | "after" | "inside";

/**
 * The drag payload rides in a custom MIME type so that dragging a file in from the desktop (which
 * Milestone 4 turns into an upload) is never mistaken for a container move.
 *
 * It lives in the protocol because the other end of a drag can be plugin code: dropping a row into a
 * document makes an embed, and the document plugin has to recognise the flavour without importing
 * anything of the shell's.
 */
export { CONTAINER_DRAG_TYPE as containerDragType } from "@note/protocol";

export const draggingId = ref<string | undefined>(undefined);

/**
 * Set to a container id to make that row open its inline rename editor as soon as it exists. Used
 * after creating a container from the context menu, where the new row is a sibling of the row the
 * menu belongs to.
 */
export const renameRequestId = ref<string | undefined>(undefined);

export function requestRename(id: string): void {
    renameRequestId.value = id;
}

export function clearRenameRequest(id: string): void {
    if (renameRequestId.value === id) {
        renameRequestId.value = undefined;
    }
}

/** When a pointer last went down anywhere in the window. See {@link pointerLeftRecently}. */
let lastPointerDown = 0;

if (typeof window !== "undefined") {
    // One listener for the whole tree, registered here rather than in `ContainerRow` — a row does
    // this once per instance, and a sidebar with two hundred rows would install two hundred copies.
    window.addEventListener(
        "pointerdown",
        () => {
            lastPointerDown = performance.now();
        },
        { capture: true }
    );
}

/**
 * Whether a click happened just now. A rename box uses it to tell a blur the *user* caused from one
 * the sidebar caused by moving the row's DOM node — see `ContainerRow`'s `onBlur`.
 */
export function pointerLeftRecently(withinMs = 300): boolean {
    return performance.now() - lastPointerDown < withinMs;
}
