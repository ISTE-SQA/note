import type { CalendarEntry } from "./events.js";
import type { EventFields } from "./model.js";
import { onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";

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

/** What a new event is called until it is called something. */
export const untitled = "New event";

/**
 * The event being written, as the grids draw it.
 *
 * A span that vanishes the moment the pointer comes up leaves the popup floating over a calendar
 * that shows no sign of what is about to be added to it — so the grids keep drawing it, in the shape
 * it will have once it exists, until it is saved or abandoned. It is a {@link EventFields} and a
 * title rather than a range of days because by then the popup may have changed either.
 */
export interface Pending {
    fields: EventFields;
    title: string;
}

/** A span the user drew, ready to be turned into an event. */
export interface Draft extends Pending {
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
 *
 * **Escape reaches the innermost of these and no others.** A date picker opened inside the
 * quick-create popup is two of them at once, and both listen on `document` in the capture phase, so
 * both hear every Escape — `stopPropagation` does nothing about that, since listeners on the *same*
 * node all run regardless. The stack below decides which one acts.
 *
 * It is a stack of what is **open**, which is not the same as a stack of what is mounted, and the
 * difference is the whole subtlety: Vue runs a child's `onMounted` before its parent's, so a field
 * that lives permanently inside the popup registers *before* the popup does. Ordering by mount put
 * the outer one on top and made Escape throw away the half-written event instead of shutting the
 * little calendar over it. Pass `active` for anything whose popup outlives its component; leave it
 * out when the component only exists while it is up, which is the usual case.
 */
const open: symbol[] = [];

/** Keypresses one of these has already answered, so no second one answers the same press. */
const answered = new WeakSet<Event>();

export function dismissible(
    close: (reason: "key" | "pointer") => void,
    active?: Ref<boolean>
): Ref<HTMLElement | undefined> {
    const element = ref<HTMLElement>();
    const token = Symbol("dismissible");

    const showing = (): boolean => active?.value !== false;

    function raise(): void {
        if (!open.includes(token)) {
            open.push(token);
        }
    }

    function drop(): void {
        const at = open.lastIndexOf(token);
        if (at >= 0) {
            open.splice(at, 1);
        }
    }

    function onKey(event: KeyboardEvent): void {
        if (event.key !== "Escape" || answered.has(event) || !showing() || open[open.length - 1] !== token) {
            return;
        }
        // Claimed on the event itself, and that is the load-bearing half. The stack alone is not
        // enough: closing pops this entry, and the *next* listener for the same keypress then finds
        // itself on top and closes too — which is how one Escape shut both the date picker and the
        // event being written behind it. Listeners on one node all run whatever `stopPropagation`
        // says, so the only thing they reliably share is the event object.
        answered.add(event);
        event.stopPropagation();
        close("key");
    }

    function onPointer(event: PointerEvent): void {
        const host = element.value;
        if (showing() && host && !event.composedPath().includes(host)) {
            close("pointer");
        }
    }

    if (active) {
        watch(active, (value) => (value ? raise() : drop()), { immediate: true });
    }

    onMounted(() => {
        if (!active) {
            raise();
        }
        // Capture, so a grid that stops propagation on its own pointers cannot keep this open.
        document.addEventListener("pointerdown", onPointer, true);
        document.addEventListener("keydown", onKey, true);
    });
    onBeforeUnmount(() => {
        drop();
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
