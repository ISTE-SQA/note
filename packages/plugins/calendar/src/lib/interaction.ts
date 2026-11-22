import type { CalendarEntry } from "./events.js";
import type { EventFields } from "./model.js";

/**
 * What the grids ask the view to do, as data rather than as behaviour.
 *
 * The month and the hour grid both raise the same two gestures — "the user chose a span of time" and
 * "the user right-clicked something" — and both are answered by chrome that has to sit *above* both
 * grids: a popup anchored in viewport coordinates cannot be drawn inside a cell that scrolls. So the
 * grids describe the gesture and `CalendarView` owns the popup and the menu, which is also what keeps
 * one keyboard-dismiss and one click-outside rule instead of four.
 */

/** The three ways of looking at a calendar. */
export type CalendarMode = "month" | "week" | "day";

/** Where on the screen the chrome should appear. Viewport coordinates, for `position: fixed`. */
export interface Anchor {
    x: number;
    y: number;
}

/** A rectangle on screen, in the same coordinates — what a popup is *about*, rather than where it opens. */
export interface Box {
    left: number;
    top: number;
    right: number;
    bottom: number;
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
 * Where the calendar is drawing the event that is being written, as one box.
 *
 * Both grids mark it the same way — `data-pending` —
 * and a run across a week is several of those marks, one per row or column it covers, so the answer is
 * the rectangle around all of them. The question is asked of the DOM rather than recomputed from the
 * dates because the grids have already done that arithmetic, in lanes and percentages that only they
 * know; measuring what they drew cannot disagree with it.
 *
 * `null` when nothing is drawn, which is the case for a draft on a day the current view does not show.
 *
 * **An attribute, not a class, and that is deliberate.** This used to look for `.is-pending`, which was
 * a styling hook — and when the grids' CSS became Tailwind utilities the class went with it, silently,
 * because nothing type-checks a `querySelectorAll` string. `drawnBox` returned `null` from then on and
 * the quick-create popup quietly went back to opening at the pointer, which is the exact behaviour the
 * function exists to prevent. `data-pending` is only ever read by this, so a pass over the styling
 * cannot carry it off.
 */
export function drawnBox(root: HTMLElement | undefined): Box | null {
    return boxAround(root, "[data-pending]");
}

/**
 * The same question about an entry that already exists: where is this event drawn, right now?
 *
 * What the card a click opens is anchored to (§7.9). `data-entry` is the container id, which both
 * grids and the agenda already carry for `reveal`, so nothing new has to be marked — and a repeating
 * series is several chips under one id, which is why this is the union rather than the first hit: the
 * card belongs beside the run, and `sideForBox` then decides whether "beside" means below.
 *
 * The id is put in the selector with `CSS.escape`, because a container id is not a value this module
 * gets to assume anything about.
 */
export function entryBox(root: HTMLElement | undefined, containerId: string): Box | null {
    return containerId ? boxAround(root, `[data-entry="${CSS.escape(containerId)}"]`) : null;
}

/**
 * The rectangle around everything a selector matches, or `null` when it matches nothing that has a
 * size. Zero-sized matches are skipped rather than counted: a chip in a week the view has scrolled
 * past is still in the DOM, and one of those in the union drags the box off to a corner of the pane.
 */
function boxAround(root: HTMLElement | undefined, selector: string): Box | null {
    if (!root) {
        return null;
    }
    let found: Box | null = null;
    for (const mark of root.querySelectorAll<HTMLElement>(selector)) {
        const box = mark.getBoundingClientRect();
        if (box.width <= 0 || box.height <= 0) {
            continue;
        }
        found = found
            ? {
                  left: Math.min(found.left, box.left),
                  top: Math.min(found.top, box.top),
                  right: Math.max(found.right, box.right),
                  bottom: Math.max(found.bottom, box.bottom)
              }
            : { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
    }
    return found;
}

/**
 * Which side of a drawn event the quick-create popup opens on.
 *
 * **The popup belongs to the event, not to the pointer.** Opening it where the mouse came up puts the
 * form over the very block it is describing about as often as not — and for a drag upwards, or one
 * that ended on a "3 more", it lands somewhere with no relationship to what is about to be created at
 * all. A form that hides its own subject is the one thing a preview behind it cannot survive. So it
 * opens alongside the drawn event: to the right of it, which is where a left-to-right reader looks
 * next.
 *
 * **A wide bar gets it underneath instead.** The panel goes on the event's *short* axis: a two-hour
 * block in a column is a tall sliver and has a side to be beside, but an all-day run across the month,
 * or the single column of the day view, is wider than the panel itself — and "beside" one of those
 * means somewhere off at the edge of the window, over the shell's own sidebar, with the event it
 * belongs to a hand's width away.
 *
 * That choice is all that is left here. The arithmetic under it used to be too — a `placeBeside` that
 * tried each of four positions in turn and clamped whatever it settled on — and that is floating-ui's
 * now: the fallback is `flip` (right to left, below to above) and the clamp is `shift`.
 *
 * **On screen beats beside.** Both popups pass `prioritize-position`, which makes that `shift` clamp
 * on both axes. Without it, a block tall enough to fill the pane and wide enough to be given "bottom"
 * had no room below and none above, and the card flipped above it and hung off the top of the window
 * with its title and Save out of reach (reported 2026-09-21). Overlapping the block is the lesser harm,
 * and it only happens when there was no side left to be beside.
 */
export function sideForBox(box: Box, panelWidth: number): "right" | "bottom" {
    return box.right - box.left > panelWidth ? "bottom" : "right";
}

/** The side a card opens on: {@link sideForBox} beside the box the grid drew, below the pointer when there is none. */
export function cardSide(box: Box | null, panelWidth: number): "right" | "bottom" {
    return box ? sideForBox(box, panelWidth) : "bottom";
}

/**
 * What a card opened over the grid is anchored to, as `anchorAt` takes it: the box the grid drew, or
 * `at` when there is none.
 */
export function anchorRect(box: Box | null, at: Anchor): { x: number; y: number; width?: number; height?: number } {
    return box
        ? { x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top }
        : { x: at.x, y: at.y };
}

/**
 * The event card (`EventCard`) and the event's own view (`EventView`), which the card mounts through
 * `ui.embed` into a shadow root of its own — so the two cannot share a component tree, and the card's
 * "open in a tab" button has to be drawn by the view, inside what scrolls, rather than floated over it
 * (reported 2026-09-21: a button fixed in the corner of a scrolling form looks stuck on top of it).
 *
 * The view finds out it is in a card from its host element, and asks the card to open the tab with a
 * composed DOM event, which crosses the shadow boundary to the card that is listening for it.
 */
export const EVENT_CARD_SLOT = "calendar-event-card";
export const OPEN_FROM_CARD = "calendar-open-from-card";

/** Whether `element` is drawn inside an event card, looking out through every shadow root. */
export function insideEventCard(element: Element | null | undefined): boolean {
    let node: Node | null | undefined = element;
    while (node) {
        if (node instanceof Element && node.closest(`[data-slot="${EVENT_CARD_SLOT}"]`)) {
            return true;
        }
        const root: Node = node.getRootNode();
        node = root instanceof ShadowRoot ? root.host : null;
    }
    return false;
}

/**
 * Whether a press on a day cell starts drawing a span of whole days. Not without `canEdit` or for a
 * button other than the main one; a touch hands its tap to `onTap` ({@link watchTap}) and draws
 * nothing. Otherwise `true`, with the pointer released from the cell it went down on.
 */
export function startsDaySpan(event: PointerEvent, canEdit: boolean, onTap: (up: PointerEvent) => void): boolean {
    if (!canEdit || event.button !== 0) {
        return false;
    }
    if (event.pointerType === "touch") {
        watchTap(event, onTap);
        return false;
    }
    // A pen drag would otherwise be captured by the cell it started in, and no other cell would ever
    // hear about the pointer crossing it.
    const target = event.target as Element;
    if (target.hasPointerCapture?.(event.pointerId)) {
        target.releasePointerCapture(event.pointerId);
    }
    return true;
}

/** How far a finger may travel and still have tapped, in CSS pixels. */
const TAP_SLOP = 10;

/**
 * A finger on a grid, which is a tap or a scroll and is never a drag.
 *
 * The grids draw a new event by dragging, and on a touch screen the same movement is how the hours
 * are scrolled: the browser takes the gesture over and says `pointercancel`, and the half-drawn block
 * was left on the grid — then made into an event by the next release anywhere. So a touch draws
 * nothing while it moves. `onTap` is called only when the finger comes up where it went down; a move
 * past {@link TAP_SLOP}, or the browser claiming the gesture, drops it without a word.
 */
export function watchTap(down: PointerEvent, onTap: (up: PointerEvent) => void): void {
    const { pointerId, clientX, clientY } = down;
    const move = (event: PointerEvent): void => {
        if (event.pointerId === pointerId && Math.hypot(event.clientX - clientX, event.clientY - clientY) > TAP_SLOP) {
            stop();
        }
    };
    const up = (event: PointerEvent): void => {
        if (event.pointerId !== pointerId) {
            return;
        }
        stop();
        onTap(event);
    };
    const cancel = (event: PointerEvent): void => {
        if (event.pointerId === pointerId) {
            stop();
        }
    };
    function stop(): void {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", cancel);
    }
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
}
