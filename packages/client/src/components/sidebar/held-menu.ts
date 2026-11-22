/**
 * A row's context menu opened by a held finger, and how it gets out of the way when the same finger
 * goes on to drag the row. A module of its own because it is a small state machine over the menu's
 * open state and the drag's position, and nothing else in the row reads any of it.
 */
import { onBeforeUnmount } from "vue";

/**
 * **A held finger is both this row's menu and the start of dragging it**, as on Android's home screen:
 * the menu opens while the finger is still down, and if the finger then carries the row away, the
 * menu gets out of the way of where it is going.
 *
 * Opening is reka's long press, at Android's own long-press timeout rather than reka's 700ms. On a
 * phone Chrome then starts its touch drag-and-drop under the open menu, and the drag works — the one
 * thing missing was the menu going away, which left the panel and its dim over the rows the row was
 * being dropped on. (DevTools' touch emulation is not a phone here: it ends its drag the moment the menu
 * mounts, so a hold there can open the menu or drag, not both. Measured, 2026-10-01.)
 *
 * Closing waits for the drag to be a drag — {@link DRAG_SLOP} from where the finger came down — and
 * never comes sooner than {@link MIN_SHOWN_MS} after the menu appeared, so a hold that turns straight
 * into a drag does not flash the panel up and away. It is instant once it comes, without the exit
 * animation: reka holds `pointer-events: none` on the page until the menu has gone, and the dim is in
 * the way.
 *
 * **What it may not assume**, because the first version did and closed nothing on an Android device:
 * the order (Chrome on Android opens the menu on its `contextmenu` and starts the drag only once the
 * finger moves, so `dragstart` can come after the menu as easily as before it), or a position on
 * `drag` (where Chrome reports 0,0 for its last event and a platform may for every one). So the
 * starting point is the `pointerdown`'s, every drag event that does carry a position is measured —
 * `dragstart` itself, the row's `drag`, and the document's `dragover`, which the drop targets depend
 * on and is the one a platform cannot leave blank — and a drag that has said nowhere where it is by
 * the time it started is taken at its word: a drag.
 */
export const LONG_PRESS_MS = 500;
const DRAG_SLOP = 16;
const MIN_SHOWN_MS = 150;

/** Where the press, the menu and the drag stand, for one row. */
interface Hold {
    /** When this row's menu opened, while it is open — reka's `ContextMenuRoot` reports it, and has no `open` to set. */
    menuOpenedAt: number | undefined;
    /** Where the finger came down on this row. */
    pressedAt: { x: number; y: number } | undefined;
    /** A drag from this row is under way, and has not yet closed the menu. */
    heldDrag: boolean;
    /** That drag began without saying where — so only the drag itself can say it moved. */
    unplaced: boolean;
    closing: ReturnType<typeof setTimeout> | undefined;
}

/** The handlers a row binds, and the two calls its own drag handlers make. */
interface HeldMenu {
    /** `pointerdown` on the row. */
    readonly onPointerDown: (event: PointerEvent) => void;
    /** `update:open` of the row's `ContextMenu`. */
    readonly onMenuOpen: (open: boolean) => void;
    /** `drag` on the row; also listened for as the document's `dragover` while a drag from it lasts. */
    readonly onDragMoved: (event: DragEvent) => void;
    /** A drag from the row has started (and was not refused). */
    readonly dragStarted: (event: DragEvent) => void;
    /** That drag has ended. */
    readonly dragEnded: () => void;
}

/**
 * A held finger opens **this** row's menu and not the tree's as well.
 *
 * `ContainerTree` wraps the whole rows container in a `ContextMenuTrigger` of its own, so that the
 * empty run under the last row is the top level and can be right-clicked into. Every row is inside
 * it. reka opens a context menu on touch by timing a `pointerdown`, and a `pointerdown` on a row
 * reaches both triggers — so a long press opened the row's ten-item menu **and** the tree's
 * three-item one, one on top of the other.
 *
 * Invisible until now: both were drawn at the point that was pressed, one over the other, and read as
 * a single menu with an odd first item. Drawn as panels at the bottom edge they are two panels.
 *
 * The mouse needs none of this — reka's `contextmenu` handler stops its own event, so a right-click
 * has always opened one — which is why this is narrowed to touch rather than stopping every
 * `pointerdown` a row sees. Measured both ways, at both widths, before and after.
 */
function pressed(hold: Hold, event: PointerEvent): void {
    if (event.pointerType === "touch") {
        event.stopPropagation();
        hold.pressedAt = { x: event.clientX, y: event.clientY };
    }
}

/** Notes the menu opening or closing; a drag that could not be measured is taken as the move. */
function menuOpened(hold: Hold, open: boolean): void {
    hold.menuOpenedAt = open ? performance.now() : undefined;
    // The menu came after a drag that could not be measured: the drag is the move.
    if (open && hold.heldDrag && hold.unplaced) {
        giveWay(hold);
    }
    if (!open) {
        clearTimeout(hold.closing);
        hold.closing = undefined;
    }
}

/** The way the panel's own drag closes it: an Escape to the content, which reka answers. */
function closeMenu(hold: Hold): void {
    hold.closing = undefined;
    for (const content of document.querySelectorAll<HTMLElement>("[data-slot=context-menu-content][data-state=open]")) {
        content.style.setProperty("animation", "none", "important");
        content.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true, cancelable: true })
        );
    }
}

/** The drag has moved: the menu goes, as soon as it has been seen. */
function giveWay(hold: Hold): void {
    if (hold.menuOpenedAt === undefined || hold.closing) {
        return;
    }
    hold.heldDrag = false;
    hold.closing = setTimeout(
        () => closeMenu(hold),
        Math.max(0, MIN_SHOWN_MS - (performance.now() - hold.menuOpenedAt))
    );
}

/** Measures one drag event against where the finger came down. A position of 0,0 is no position. */
function dragMoved(hold: Hold, event: DragEvent): void {
    if (!hold.heldDrag || (event.clientX === 0 && event.clientY === 0)) {
        return;
    }
    hold.unplaced = false;
    if (hold.menuOpenedAt === undefined || !hold.pressedAt) {
        return;
    }
    if (Math.hypot(event.clientX - hold.pressedAt.x, event.clientY - hold.pressedAt.y) >= DRAG_SLOP) {
        giveWay(hold);
    }
}

/**
 * One row's held menu, created in its `setup`: the handlers bound to its own {@link Hold}, and the
 * cleanup when the row unmounts.
 */
export function useHeldMenu(): HeldMenu {
    const hold: Hold = {
        menuOpenedAt: undefined,
        pressedAt: undefined,
        heldDrag: false,
        unplaced: false,
        closing: undefined
    };
    const onDragMoved = (event: DragEvent): void => dragMoved(hold, event);
    onBeforeUnmount(() => {
        clearTimeout(hold.closing);
        document.removeEventListener("dragover", onDragMoved, true);
    });
    return {
        onPointerDown: (event) => pressed(hold, event),
        onMenuOpen: (open) => menuOpened(hold, open),
        onDragMoved,
        dragStarted: (event) => {
            hold.heldDrag = true;
            hold.unplaced = event.clientX === 0 && event.clientY === 0;
            document.addEventListener("dragover", onDragMoved, true);
            if (hold.unplaced) {
                // Nowhere to measure from: the platform's own drag gesture is the evidence of a move.
                giveWay(hold);
            } else {
                onDragMoved(event);
            }
        },
        dragEnded: () => {
            hold.heldDrag = false;
            hold.unplaced = false;
            document.removeEventListener("dragover", onDragMoved, true);
        }
    };
}
