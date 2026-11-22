import { onBeforeUnmount, onMounted, type Ref } from "vue";

/**
 * A row a finger can throw off the side of the list: the phone's "close this tab".
 *
 * Delegated from the list rather than bound per row, like `useLongPressSort` beside it, so a row that
 * arrives later needs nothing. A row opts in with `data-swipe-row`, and `onSwipe` is told which one.
 *
 * Touch only. The rows carry `touch-action: pan-y`, which leaves vertical travel to the browser — the
 * list still scrolls, and a scroll cancels the pointer, which ends the swipe — and gives horizontal
 * travel to this. A swipe starts once the finger has gone `SLOP` sideways and clearly more sideways
 * than down; before that it can still become a scroll, a tap, or the long press that lifts the row.
 * Let go past `THROW` of the row's width and it leaves; short of it, it springs back.
 */

const SLOP = 10;
const THROW = 0.35;
const LEAVE_MS = 160;

/**
 * What a move of `dx`, `dy` from the press says about the gesture: `"theirs"` once it is clearly
 * vertical, `"swipe"` once it is clearly sideways, `"undecided"` until then.
 */
function decide(dx: number, dy: number): "theirs" | "undecided" | "swipe" {
    if (Math.abs(dy) > SLOP && Math.abs(dy) >= Math.abs(dx)) {
        return "theirs";
    }
    if (Math.abs(dx) <= SLOP || Math.abs(dx) < Math.abs(dy) * 1.5) {
        return "undecided";
    }
    return "swipe";
}

/** Clears what a swipe put on the row, springing it back when `animate`. */
function reset(element: HTMLElement, animate = false): void {
    element.style.transition = animate ? `transform ${LEAVE_MS}ms ease-out, opacity ${LEAVE_MS}ms ease-out` : "";
    element.style.transform = "";
    element.style.opacity = "";
}

/** A swiped row let go of: thrown off the side past `THROW` of its width, sprung back short of it. */
function letGo(swiped: HTMLElement, dx: number, options: SwipeAwayOptions): void {
    const width = swiped.offsetWidth;
    swiped.style.transition = `transform ${LEAVE_MS}ms ease-out, opacity ${LEAVE_MS}ms ease-out`;
    if (Math.abs(dx) > width * THROW) {
        swiped.style.transform = `translateX(${Math.sign(dx) * width}px)`;
        swiped.style.opacity = "0";
        setTimeout(() => {
            options.onSwipe(swiped);
            // The element may be reused for the next row once the list re-renders.
            reset(swiped);
        }, LEAVE_MS);
    } else {
        reset(swiped, true);
    }
}

/** The swipeable row a touch landed on under `list`, or `null` for any other press. */
function swipeRowUnder(event: PointerEvent, list: HTMLElement | null): HTMLElement | null {
    if (event.pointerType !== "touch") {
        return null;
    }
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-swipe-row]") : null;
    return target && list?.contains(target) ? target : null;
}

/** The row following the finger `dx` sideways, fading as it goes. */
function drag(row: HTMLElement, dx: number): void {
    row.style.transform = `translateX(${dx}px)`;
    row.style.opacity = String(Math.max(0.3, 1 - Math.abs(dx) / row.offsetWidth));
}

/** Lets `swallow` eat the click a release is about to produce, and only that one. */
function swallowNextClick(swallow: (event: Event) => void): void {
    document.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => document.removeEventListener("click", swallow, { capture: true }), 0);
}

/** The document-level listeners that follow one press. */
interface PointerHandlers {
    move(event: PointerEvent): void;
    up(event: PointerEvent): void;
    cancel(event: PointerEvent): void;
}

/** Adds (`on`) or removes the press's document-level listeners, in the capture phase. */
function followPointer(on: boolean, handlers: PointerHandlers): void {
    if (on) {
        document.addEventListener("pointermove", handlers.move, true);
        document.addEventListener("pointerup", handlers.up, true);
        document.addEventListener("pointercancel", handlers.cancel, true);
    } else {
        document.removeEventListener("pointermove", handlers.move, true);
        document.removeEventListener("pointerup", handlers.up, true);
        document.removeEventListener("pointercancel", handlers.cancel, true);
    }
}

/** What a list of swipeable rows is told. */
export interface SwipeAwayOptions {
    onSwipe(row: HTMLElement): void;
}

/** One list's swipe: the press being followed, if any, and the listeners that follow it. */
interface SwipeState {
    readonly list: Readonly<Ref<HTMLElement | null>>;
    readonly options: SwipeAwayOptions;
    /** The document-level listeners of this list's presses; one identity for its whole life. */
    readonly handlers: PointerHandlers;
    /** Eats the click a release produces; one identity for this list's whole life. */
    readonly swallow: (event: Event) => void;
    row: HTMLElement | null;
    pointer: number;
    fromX: number;
    fromY: number;
    dx: number;
    engaged: boolean;
}

/** A press on the list: starts following it when it is a touch on a swipeable row and none is held. */
function onPointerDown(state: SwipeState, event: PointerEvent): void {
    const target = state.row ? null : swipeRowUnder(event, state.list.value);
    if (!target) {
        return;
    }
    state.row = target;
    state.pointer = event.pointerId;
    state.fromX = event.clientX;
    state.fromY = event.clientY;
    state.dx = 0;
    state.engaged = false;
    followPointer(true, state.handlers);
}

/** The followed finger moving: decides the gesture, then drags the row once it is a swipe. */
function onPointerMove(state: SwipeState, event: PointerEvent): void {
    if (!state.row || event.pointerId !== state.pointer) {
        return;
    }
    state.dx = event.clientX - state.fromX;
    const dy = event.clientY - state.fromY;
    if (!state.engaged) {
        const decision = decide(state.dx, dy);
        if (decision === "theirs") {
            // A scroll, or a long press being dragged: not ours.
            stop(state);
            return;
        }
        if (decision === "undecided") {
            return;
        }
        state.engaged = true;
        state.row.style.transition = "none";
    }
    drag(state.row, state.dx);
}

/** Ends the press when `event` is its pointer, and says which row it had swiped, if any. */
function end(state: SwipeState, event: PointerEvent): HTMLElement | null {
    if (!state.row || event.pointerId !== state.pointer) {
        return null;
    }
    const swiped = state.engaged ? state.row : null;
    stop(state);
    return swiped;
}

/** The followed finger lifted: a swiped row is let go of, and the click the lift makes is eaten. */
function onPointerUp(state: SwipeState, event: PointerEvent): void {
    const swiped = end(state, event);
    if (!swiped) {
        return;
    }
    // The tap that the lifted finger would otherwise also be.
    swallowNextClick(state.swallow);
    letGo(swiped, state.dx, state.options);
}

/** The followed press cancelled by the browser: a swiped row springs back. */
function onPointerCancel(state: SwipeState, event: PointerEvent): void {
    const cancelled = end(state, event);
    if (cancelled) {
        reset(cancelled, true);
    }
}

/** Forgets the press and stops following the pointer. */
function stop(state: SwipeState): void {
    state.row = null;
    state.pointer = -1;
    state.engaged = false;
    followPointer(false, state.handlers);
}

/** Lets the `data-swipe-row` rows under `list` be thrown off sideways; see the module comment. */
export function useSwipeAway(list: Readonly<Ref<HTMLElement | null>>, options: SwipeAwayOptions): void {
    const state: SwipeState = {
        list,
        options,
        handlers: {
            move: (event) => onPointerMove(state, event),
            up: (event) => onPointerUp(state, event),
            cancel: (event) => onPointerCancel(state, event)
        },
        swallow: (event) => {
            event.stopPropagation();
            event.preventDefault();
        },
        row: null,
        pointer: -1,
        fromX: 0,
        fromY: 0,
        dx: 0,
        engaged: false
    };
    const onDown = (event: PointerEvent): void => onPointerDown(state, event);

    onMounted(() => list.value?.addEventListener("pointerdown", onDown));
    onBeforeUnmount(() => {
        list.value?.removeEventListener("pointerdown", onDown);
        stop(state);
    });
}
