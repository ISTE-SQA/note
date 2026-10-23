import { watchLoopStalls } from "../src/loop-stalls.js";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * How long the loop was held during one request's wait — the half of a slow answer from the copy
 * that its own duration cannot tell apart from a slow lookup (exported opens, 2026-10-19).
 */
afterEach(() => {
    vi.useRealTimers();
});

/** A clock the test moves, and a way to run the timer late by `late` milliseconds. */
function clocked() {
    let now = 0;
    const stalls = watchLoopStalls(() => now);
    return {
        stalls,
        at: () => now,
        tick(late = 0) {
            now += 50 + late;
            vi.advanceTimersByTime(50);
        }
    };
}

describe("watchLoopStalls", () => {
    it("counts a late timer as a stall, and ordinary jitter as nothing", () => {
        vi.useFakeTimers();
        const clock = clocked();
        const asked = clock.at();
        clock.tick(3);
        expect(clock.stalls.since(asked)).toBe(0);
        clock.tick(400);
        expect(clock.stalls.since(asked)).toBe(400);
        clock.stalls.stop();
    });

    it("counts only the part of a stall after the request arrived", () => {
        vi.useFakeTimers();
        const clock = clocked();
        clock.tick(0);
        const asked = clock.at() + 300;
        clock.tick(1000);
        expect(clock.stalls.since(asked)).toBe(clock.at() - asked);
        clock.stalls.stop();
    });

    it("finds the part of a stall from before the request arrived, which held it at the door", () => {
        vi.useFakeTimers();
        const clock = clocked();
        clock.tick(0);
        const stallBegan = clock.at();
        clock.tick(1000);
        // The request was accepted only once the loop was free, 1050 ms after the stall began.
        const arrived = clock.at();
        expect(clock.stalls.since(arrived)).toBe(0);
        expect(clock.stalls.within(arrived - 2000, arrived)).toBe(arrived - stallBegan - 50);
        expect(clock.stalls.within(arrived - 300, arrived)).toBe(300);
        clock.stalls.stop();
    });

    it("does not credit a suspended process's sleep to the first request after it", () => {
        vi.useFakeTimers();
        const clock = clocked();
        const asked = clock.at();
        clock.tick(55 * 60_000);
        expect(clock.stalls.since(asked)).toBe(0);
        clock.stalls.stop();
    });
});
