import type { Ref } from "vue";

/**
 * How the calendar's grid moves when it is paged: the nudge the surface makes after a step, and the
 * sideways swipe that steps it on a narrow pane.
 *
 * Its own module because neither touches what the calendar shows — they take the surface element and
 * the view's `step`, and keep only their own timing between gestures.
 */

/**
 * The nudge, played on `surface` after the view has rendered the step: `1` and `-1` slide in from
 * that side, `0` (a change of mode) only fades. A step that follows hard on the last one cancels what
 * is running and simply lands, as `CalendarView` explains where it creates the surface.
 */
export function useSweep(surface: Readonly<Ref<HTMLElement | undefined>>): (direction: -1 | 0 | 1) => void {
    const stillness = 260;
    let movedAt = 0;
    let moving: Animation | undefined;

    return function sweep(direction: -1 | 0 | 1): void {
        const element = surface.value;
        // Not the view's `now` ref: that one is the clock, and this is only how long since the last step.
        const at = Date.now();
        const rapid = at - movedAt < stillness;
        movedAt = at;

        moving?.cancel();
        if (!element || rapid || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
            return;
        }
        // A step travels; a change of mode is the same view of the same days, so it only fades.
        const from = direction === 0 ? "none" : `translateX(${direction * 1.25}rem)`;
        moving = element.animate(
            [
                { transform: from, opacity: 0.35 },
                { transform: "none", opacity: 1 }
            ],
            {
                duration: 170,
                easing: "ease-out"
            }
        );
    };
}

/** The surface's touch handlers for {@link useSwipe}. */
export interface Swipe {
    /** `touchstart`: remembers where a one-finger touch began, on the narrow bar only. */
    swipeStart: (event: TouchEvent) => void;
    /** `touchend`: steps the calendar if the touch travelled plainly sideways. */
    swipeEnd: (event: TouchEvent) => void;
}

/**
 * A sideways swipe over the grid pages it, the way every phone calendar does. Only a swipe that is
 * plainly sideways — twice as far across as down — so scrolling the hours never pages by accident; and
 * only on the narrow bar, where the arrows are small and far from the thumb.
 */
export function useSwipe(compact: Readonly<Ref<boolean>>, step: (direction: -1 | 1) => void): Swipe {
    const SWIPE = 60;
    let swipeFrom: { x: number; y: number } | undefined;
    function swipeStart(event: TouchEvent): void {
        const touch = event.touches[0];
        swipeFrom =
            compact.value && event.touches.length === 1 && touch ? { x: touch.clientX, y: touch.clientY } : undefined;
    }
    function swipeEnd(event: TouchEvent): void {
        const from = swipeFrom;
        const touch = event.changedTouches[0];
        swipeFrom = undefined;
        if (!from || !touch) {
            return;
        }
        const dx = touch.clientX - from.x;
        const dy = touch.clientY - from.y;
        if (Math.abs(dx) > SWIPE && Math.abs(dx) > 2 * Math.abs(dy)) {
            step(dx < 0 ? 1 : -1);
        }
    }
    return { swipeStart, swipeEnd };
}
