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

/** What a list of swipeable rows is told. */
export interface SwipeAwayOptions {
    onSwipe(row: HTMLElement): void;
}

/** Lets the `data-swipe-row` rows under `list` be thrown off sideways; see the module comment. */
export function useSwipeAway(list: Readonly<Ref<HTMLElement | null>>, options: SwipeAwayOptions): void {
    let row: HTMLElement | null = null;
    let pointer = -1;
    let fromX = 0;
    let fromY = 0;
    let dx = 0;
    let engaged = false;

    function onPointerDown(event: PointerEvent): void {
        if (event.pointerType !== "touch" || row) {
            return;
        }
        const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-swipe-row]") : null;
        if (!target || !list.value?.contains(target)) {
            return;
        }
        row = target;
        pointer = event.pointerId;
        fromX = event.clientX;
        fromY = event.clientY;
        dx = 0;
        engaged = false;
        document.addEventListener("pointermove", onPointerMove, true);
        document.addEventListener("pointerup", onPointerUp, true);
        document.addEventListener("pointercancel", onPointerCancel, true);
    }

    function onPointerMove(event: PointerEvent): void {
        if (!row || event.pointerId !== pointer) {
            return;
        }
        dx = event.clientX - fromX;
        const dy = event.clientY - fromY;
        if (!engaged) {
            const decision = decide(dx, dy);
            if (decision === "theirs") {
                // A scroll, or a long press being dragged: not ours.
                stop();
                return;
            }
            if (decision === "undecided") {
                return;
            }
            engaged = true;
            row.style.transition = "none";
        }
        row.style.transform = `translateX(${dx}px)`;
        row.style.opacity = String(Math.max(0.3, 1 - Math.abs(dx) / row.offsetWidth));
    }

    function onPointerUp(event: PointerEvent): void {
        if (!row || event.pointerId !== pointer) {
            return;
        }
        const swiped = row;
        const wasEngaged = engaged;
        stop();
        if (!wasEngaged) {
            return;
        }
        // The tap that the lifted finger would otherwise also be.
        document.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => document.removeEventListener("click", swallow, { capture: true }), 0);
        letGo(swiped, dx, options);
    }

    function onPointerCancel(event: PointerEvent): void {
        if (!row || event.pointerId !== pointer) {
            return;
        }
        const cancelled = row;
        const wasEngaged = engaged;
        stop();
        if (wasEngaged) {
            reset(cancelled, true);
        }
    }

    function swallow(event: Event): void {
        event.stopPropagation();
        event.preventDefault();
    }

    function stop(): void {
        row = null;
        pointer = -1;
        engaged = false;
        document.removeEventListener("pointermove", onPointerMove, true);
        document.removeEventListener("pointerup", onPointerUp, true);
        document.removeEventListener("pointercancel", onPointerCancel, true);
    }

    onMounted(() => list.value?.addEventListener("pointerdown", onPointerDown));
    onBeforeUnmount(() => {
        list.value?.removeEventListener("pointerdown", onPointerDown);
        stop();
    });
}
