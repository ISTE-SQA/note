/**
 * **How long this process could not run anything**, over a window of time (2026-10-19).
 *
 * An exported open from the Android app showed reads the copy answered taking 1.3–3.2 s, and even
 * `/favicon.svg` 1.8 s, after the phone had slept for an hour — while the same reads take a few
 * milliseconds on a desktop. Either the copy's lookups were slow or the process was busy with
 * something else (the catch-up after a wake is the suspect), and an answer's own duration cannot tell
 * those apart. This can: a timer that should fire every {@link TICK_MS} and fired late was late
 * because the event loop was held, and the lateness is how long it was held.
 *
 * `perf_hooks.monitorEventLoopDelay` measures the same thing, as a histogram since the last reset —
 * which is one window for the whole process, where each request needs its own.
 */

const TICK_MS = 50;
/** Lateness below this is a timer's ordinary jitter, not a stall. */
const NOISE_MS = 10;
/**
 * Lateness above this is the operating system suspending the process — a phone asleep, a laptop
 * shut — not work holding the loop, and counting it would credit an hour of sleep to the first
 * request after waking.
 */
const SUSPENDED_MS = 10_000;
const KEPT_MS = 120_000;

export interface LoopStalls {
    /** Milliseconds the loop was held since `since` (a `performance.now()`), as far as can be told. */
    since(since: number): number;
    stop(): void;
}

export function watchLoopStalls(now: () => number = () => performance.now()): LoopStalls {
    /** Each stall as [when it ended, how long it was]. Oldest first. */
    const stalls: [number, number][] = [];
    let expected = now() + TICK_MS;
    const timer = setInterval(() => {
        const at = now();
        const late = at - expected;
        expected = at + TICK_MS;
        if (late >= NOISE_MS && late < SUSPENDED_MS) {
            stalls.push([at, late]);
        }
        while (stalls.length > 0 && stalls[0]![0] < at - KEPT_MS) {
            stalls.shift();
        }
    }, TICK_MS);
    timer.unref?.();
    return {
        since(since) {
            let total = 0;
            for (let index = stalls.length - 1; index >= 0; index -= 1) {
                const [ended, late] = stalls[index]!;
                if (ended <= since) {
                    break;
                }
                // Only the part of a stall after `since` was this window's to wait through.
                total += Math.min(late, ended - since);
            }
            return total;
        },
        stop() {
            clearInterval(timer);
        }
    };
}
