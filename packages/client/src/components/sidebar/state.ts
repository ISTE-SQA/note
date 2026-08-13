import { ref } from "vue";

/**
 * The sidebar's own ephemeral state: which row should open its rename editor next, and when a pointer
 * last went down. Neither belongs in the container store — nothing outside the tree cares, and both
 * are gone on reload — but both are shared between sibling rows, so a module singleton it is.
 */

/** Where a drop would put the dragged container relative to the row under the pointer. */
export type DropPosition = "before" | "after" | "inside";

/**
 * Dragging itself has moved to `@/state/drag` (ADR 0012). It stopped being the sidebar's: a row, a
 * tab and a block in a document are one gesture with one payload now, and two of those three are
 * nowhere near this file.
 */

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
