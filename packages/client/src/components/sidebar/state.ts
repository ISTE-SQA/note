import { childrenOf, containersById } from "@/state/containers";
import { nextTick, ref, shallowRef, type ShallowRef } from "vue";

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

/** Asks the row for `id` to open its rename editor as soon as it is mounted. See {@link renameRequestId}. */
export function requestRename(id: string): void {
    renameRequestId.value = id;
}

/** Withdraws a rename request, but only if it is still the one for `id` — a newer request is left alone. */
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

/* --- the row the keyboard is aimed at ------------------------------------------------------------ */

/**
 * What a focused row lets the shell do to it.
 *
 * Both members are functions rather than data because both are questions the *row* answers: whether
 * it may be deleted is its type and the user's permission on it, and either can change while the row
 * keeps the focus. Copying the answers in at focus time would freeze them.
 */
export interface FocusedRow {
    id: string;
    /** Whether `Delete` applies right now — the keyboard's half of what the context menu asks. */
    canDelete(): boolean;
    remove(): void;
}

const focused = shallowRef<FocusedRow | undefined>(undefined);

/**
 * The row that holds the DOM focus, or nothing when the focus is anywhere else in the shell.
 *
 * This exists because a global chord has to know *which* row it is about, and the selected container
 * is not the answer. Selection follows the panes (`selectedContainerId`), so it names whatever the
 * active tab shows — and on a link row it names the link's **target**, which lives somewhere else
 * entirely. `Delete` keyed off selection would therefore take away the thing a link points at instead
 * of the second name somebody put in the tree, which is the one thing §2.3 says a link must never do.
 *
 * Rows are focusable (`tabindex="-1"`) for this: without it a click lands on the tree's scroll
 * viewport, and the keyboard is left pointing at the sidebar in general rather than at one row.
 */
export const focusedRow: Readonly<ShallowRef<FocusedRow | undefined>> = focused;

/** Registers the row that just took the DOM focus as {@link focusedRow}. See {@link rowBlurred}. */
export function rowFocused(row: FocusedRow): void {
    focused.value = row;
}

/**
 * Only if the slot is still that row's. Focus leaving one row for the next arrives here before the
 * new row registers, but a row unmounting — collapsed, deleted, moved — gets no focus event at all
 * and calls this from its teardown, by which time the slot may already belong to somebody else.
 */
export function rowBlurred(id: string): void {
    if (focused.value?.id === id) {
        focused.value = undefined;
    }
}

/**
 * **The row the keyboard should land on once this one goes away**: the sibling above it, failing that
 * the one below, failing that the container it was in.
 *
 * Deleting a row otherwise leaves the keyboard pointing at nothing — the row unmounts, the focus
 * falls to the document, and the tree's own chords stop applying. `Mod+Z` is the one that makes this
 * worth doing: pressing undo straight after a delete is the commonest reflex there is, and a guard
 * that asks for a focused row has to be given one.
 *
 * `excluding` is the rest of a multiple delete — the sibling above may well be going too.
 */
export function neighbourOf(id: string, excluding: readonly string[] = []): string | undefined {
    const parentId = containersById.get(id)?.parentId;
    if (parentId === null || parentId === undefined) {
        return undefined;
    }
    const going = new Set([id, ...excluding]);
    const siblings = childrenOf(parentId);
    const at = siblings.findIndex((sibling) => sibling.id === id);
    if (at < 0) {
        return parentId;
    }
    const above = siblings
        .slice(0, at)
        .reverse()
        .find((sibling) => !going.has(sibling.id));
    const below = siblings.slice(at + 1).find((sibling) => !going.has(sibling.id));
    return (above ?? below)?.id ?? parentId;
}

/**
 * Puts the keyboard on a row, once it is drawn.
 *
 * A few attempts rather than one `nextTick`: the row this is aimed at may be waiting on a listing
 * that has not landed yet — the level refreshes after a delete — and a focus call against a node that
 * does not exist is silently nothing. A row that never appears (the private root, which is the
 * sidebar itself rather than a row in it) simply ends the loop.
 */
export async function focusRow(id: string | undefined): Promise<void> {
    if (id === undefined || typeof document === "undefined") {
        return;
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
        await nextTick();
        const element = document.querySelector(`[data-container-id="${CSS.escape(id)}"]`);
        if (element instanceof HTMLElement) {
            element.focus();
            return;
        }
        await new Promise((frame) => requestAnimationFrame(frame));
    }
}
