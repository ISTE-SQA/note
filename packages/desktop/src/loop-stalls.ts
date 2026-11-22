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
    /**
     * Milliseconds the loop was held between `from` and `to`. Read late enough, this also finds a
     * stall that was still going on at `to` (2026-10-23). A request that arrived during a stall was
     * held by it before it arrived, and {@link since} cannot see that time. The export showed 25 reads
     * answered in 2–3 ms here that took a second each in the WebView.
     */
    within(from: number, to: number): number;
    stop(): void;
}

/**
 * Starts timing the event loop, so a request can say how much of its time this process was busy
 * with something else.
 */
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
    const within = (from: number, to: number): number => {
        let total = 0;
        for (let index = stalls.length - 1; index >= 0; index -= 1) {
            const [ended, late] = stalls[index]!;
            if (ended <= from) {
                break;
            }
            // Only the part of a stall inside the window was this window's to wait through.
            total += Math.max(0, Math.min(ended, to) - Math.max(ended - late, from));
        }
        return total;
    };
    return {
        since: (since) => within(since, Infinity),
        within,
        stop() {
            clearInterval(timer);
        }
    };
}
