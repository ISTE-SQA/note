/**
 * The arithmetic behind a row that is flicked off the side of a list, the way Android's
 * notification shade does it (`SwipeHelper` in SystemUI). Pure, so the decision can be tested
 * without a finger; the component owns the pointer events and the styles.
 *
 * ### Why speed and not only distance
 *
 * A swipe that only counted distance had to be dragged a third of the screen before it let go, and
 * that is what made it feel heavy: nobody drags a notification away, they flick it. Android
 * dismisses on **either** — the row has travelled {@link DISMISS_FRACTION} of its width, or the
 * finger left it moving faster than {@link FLING_VELOCITY} in the direction it was already going. The
 * second is the one people actually use, and it is what lets a short, quick flick of a couple of
 * centimetres throw the row out.
 *
 * The speed is the finger's over the last {@link VELOCITY_WINDOW_MS} before it lifted, fitted with a
 * straight line through those samples rather than taken from the last two: a single late sample is
 * noisy enough on a touch screen to turn a careful drag into a fling or a flick into nothing. A finger
 * that rested for {@link STOPPED_MS} before lifting reads as still, as Android's tracker has it —
 * which is right, because a row held at rest and let go is a row somebody decided not to throw.
 */

/** How far, as a share of the row's width, a slow drag has to take it. Android's own is 0.4. */
export const DISMISS_FRACTION = 0.35;

/**
 * The flick, in CSS pixels per millisecond: 0.5 is Android's `SWIPE_ESCAPE_VELOCITY` of 500 dp/s,
 * and a CSS pixel is the phone's dp.
 */
export const FLING_VELOCITY = 0.5;

/** How far back the velocity looks. Android's `VelocityTracker` horizon is the same 100 ms. */
export const VELOCITY_WINDOW_MS = 100;

/**
 * A finger that has not moved for this long before it lifts had stopped. A browser sends no
 * `pointermove` for a finger at rest, so without this the last movement — however long ago — would
 * still be read as the speed it left with. Android's `ASSUME_POINTER_STOPPED_TIME` is the same 40 ms.
 */
export const STOPPED_MS = 40;

/**
 * Past this share of the width the row is fully transparent. Android fades its notifications out
 * over the first 60% of the width, so a row at the dismiss threshold is already visibly going.
 */
export const FADE_FRACTION = 0.6;

export interface Sample {
    t: number;
    x: number;
    y: number;
}

/** Remembers the finger's recent positions and answers how fast it was moving when it stopped. */
export class VelocityTracker {
    private samples: Sample[] = [];

    add(t: number, x: number, y: number): void {
        this.samples.push({ t, x, y });
        // Kept a little past the window, so the newest sample always has its whole window behind it.
        const horizon = t - VELOCITY_WINDOW_MS * 2;
        while (this.samples.length > 2 && this.samples[0]!.t < horizon) {
            this.samples.shift();
        }
    }

    /**
     * The velocity the finger left with, given where and when it lifted. The lift's own position
     * counts only when it moved: it usually repeats the last `pointermove`, and a repeated point at a
     * later time is a pause the finger never made.
     */
    release(t: number, x: number, y: number): { x: number; y: number } {
        const last = this.samples.at(-1);
        if (last && last.x === x && last.y === y) {
            return t - last.t > STOPPED_MS ? { x: 0, y: 0 } : this.velocity();
        }
        this.add(t, x, y);
        return this.velocity();
    }

    reset(): void {
        this.samples = [];
    }

    /** Pixels per millisecond along each axis, over the window ending at the newest sample. */
    velocity(): { x: number; y: number } {
        const last = this.samples.at(-1);
        if (!last) {
            return { x: 0, y: 0 };
        }
        const recent = this.samples.filter((sample) => sample.t >= last.t - VELOCITY_WINDOW_MS);
        return { x: slope(recent, "x"), y: slope(recent, "y") };
    }
}

/** The least-squares slope of one coordinate over time, or 0 when the samples do not span any. */
function slope(samples: readonly Sample[], axis: "x" | "y"): number {
    if (samples.length < 2) {
        return 0;
    }
    const meanT = samples.reduce((sum, sample) => sum + sample.t, 0) / samples.length;
    const meanV = samples.reduce((sum, sample) => sum + sample[axis], 0) / samples.length;
    let numerator = 0;
    let denominator = 0;
    for (const sample of samples) {
        numerator += (sample.t - meanT) * (sample[axis] - meanV);
        denominator += (sample.t - meanT) ** 2;
    }
    return denominator === 0 ? 0 : numerator / denominator;
}

export interface SwipeRelease {
    /** Where the row is, in pixels from rest; the sign is the side it is on. */
    offset: number;
    width: number;
    /** The finger's velocity when it lifted, from {@link VelocityTracker}. */
    velocity: { x: number; y: number };
}

/**
 * What the row does when the finger lets go: leave towards a side (`1` right, `-1` left), or
 * spring back (`0`).
 *
 * A flick counts only when it is mostly sideways and in the direction the row is already displaced,
 * as Android's `swipedFastEnough` has it. A flick the *other* way is somebody changing their mind,
 * and brings the row back even from past the distance threshold — the row was going to go, and the
 * finger said no.
 */
export function swipeOutcome({ offset, width, velocity }: SwipeRelease): -1 | 0 | 1 {
    if (offset === 0 || width <= 0) {
        return 0;
    }
    const side = offset > 0 ? 1 : -1;
    const sideways = Math.abs(velocity.x) > Math.abs(velocity.y);
    const flung = sideways && Math.abs(velocity.x) >= FLING_VELOCITY;
    if (flung) {
        return Math.sign(velocity.x) === side ? side : 0;
    }
    return Math.abs(offset) >= width * DISMISS_FRACTION ? side : 0;
}

/** The row's opacity at an offset: fully there at rest, gone at {@link FADE_FRACTION} of its width. */
export function swipeOpacity(offset: number, width: number): number {
    if (width <= 0) {
        return 1;
    }
    return Math.max(0, 1 - Math.abs(offset) / (width * FADE_FRACTION));
}

/**
 * How long the row takes to cover the rest of the way out, in milliseconds.
 *
 * At the speed the finger left it, so a flick carries on at the flick's pace instead of slowing
 * down into an animation of its own — the thing that makes a thrown row look thrown. Bounded both
 * ways: a very fast flick still has a frame or two to be seen leaving, and a row let go past the
 * threshold at rest does not crawl out.
 */
export function leaveDuration(offset: number, width: number, velocityX: number): number {
    const remaining = Math.max(0, width - Math.abs(offset));
    const speed = Math.abs(velocityX);
    const atSpeed = speed > 0 ? remaining / speed : Number.POSITIVE_INFINITY;
    return Math.round(Math.min(250, Math.max(80, atSpeed)));
}
