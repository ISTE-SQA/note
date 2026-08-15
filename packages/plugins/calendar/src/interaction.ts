import type { CalendarEntry } from "./events.js";
import type { EventFields } from "./model.js";
import { onBeforeUnmount, onMounted, ref, type Ref } from "vue";

/**
 * What the grids ask the view to do, as data rather than as behaviour.
 *
 * The month and the hour grid both raise the same two gestures — "the user chose a span of time" and
 * "the user right-clicked something" — and both are answered by chrome that has to sit *above* both
 * grids: a popup anchored in viewport coordinates cannot be drawn inside a cell that scrolls. So the
 * grids describe the gesture and `CalendarView` owns the popup and the menu, which is also what keeps
 * one keyboard-dismiss and one click-outside rule instead of four.
 */

/** Where on the screen the chrome should appear. Viewport coordinates, for `position: fixed`. */
export interface Anchor {
    x: number;
    y: number;
}

/** A span the user drew, ready to be turned into an event. */
export interface Draft {
    fields: EventFields;
    at: Anchor;
}

/**
 * What a context menu was opened on.
 *
 * `slot` carries the day or hour under the pointer, so "New event" from a menu lands where the menu
 * was opened rather than at some default the user has to correct.
 */
export type MenuTarget = { kind: "event"; entry: CalendarEntry } | { kind: "slot"; at: Date; allDay: boolean };

export interface MenuRequest {
    target: MenuTarget;
    at: Anchor;
}

/** The pointer position of a mouse event, as the chrome above wants it. */
export function anchorOf(event: MouseEvent): Anchor {
    return { x: event.clientX, y: event.clientY };
}

/**
 * Escape, or a press anywhere else, closes the thing. Shared because a popup and a menu that
 * disagreed about this would be two different products.
 *
 * The outside test walks {@link Event.composedPath} rather than asking the target what it is inside
 * of: this plugin is mounted in a shadow root, so a listener on `document` is handed the *host*
 * element as the target and a `closest()` from there can never find anything of ours — it would
 * report every click as outside, including the ones on the popup's own inputs.
 *
 * `close` is told **how** it was dismissed, because the two are not always the same request. Escape
 * inside a field that is being edited means "undo this edit", and only a second one means "close" —
 * whereas a press outside is unambiguous however deep in the popup you were.
 */
export function dismissible(close: (reason: "key" | "pointer") => void): Ref<HTMLElement | undefined> {
    const element = ref<HTMLElement>();

    function onKey(event: KeyboardEvent): void {
        if (event.key === "Escape") {
            event.stopPropagation();
            close("key");
        }
    }

    function onPointer(event: PointerEvent): void {
        const host = element.value;
        if (host && !event.composedPath().includes(host)) {
            close("pointer");
        }
    }

    onMounted(() => {
        // Capture, so a grid that stops propagation on its own pointers cannot keep this open.
        document.addEventListener("pointerdown", onPointer, true);
        document.addEventListener("keydown", onKey, true);
    });
    onBeforeUnmount(() => {
        document.removeEventListener("pointerdown", onPointer, true);
        document.removeEventListener("keydown", onKey, true);
    });

    return element;
}

/**
 * Keeps a floating box on screen: it opens at the pointer, and is pushed back inside the viewport
 * when that would put it through the right-hand edge or below the fold.
 *
 * A menu opened on the last row of the month is the case that matters — the useful items are at the
 * bottom of it, and they are exactly the ones that fall off the screen.
 */
export function keepOnScreen(element: HTMLElement, at: Anchor, margin = 8): { left: number; top: number } {
    const box = element.getBoundingClientRect();
    const left = Math.max(margin, Math.min(at.x, window.innerWidth - box.width - margin));
    const top = Math.max(margin, Math.min(at.y, window.innerHeight - box.height - margin));
    return { left, top };
}
