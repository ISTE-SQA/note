import { clearanceAbove, reserveSpace, type ReservedBox } from "@/state/reserved";
import { describe, expect, it } from "vitest";
import { effectScope, nextTick, watchPostEffect } from "vue";

/**
 * The geometry of ADR 0016: where a floating control may sit once the containers underneath it have
 * said what must stay clear. Everything else in `state/reserved.ts` is measurement and observers; this
 * is the part with a decision in it.
 */

/** A pane area 1000 wide and 800 tall, with its top left corner at the origin. */
const AREA: ReservedBox = { top: 0, right: 1000, bottom: 800, left: 0 };
const BUTTON = { width: 44, height: 44, inset: 16, gap: 12 };

function box(left: number, top: number, right: number, bottom: number): ReservedBox {
    return { left, top, right, bottom };
}

describe("clearanceAbove", () => {
    it("leaves the control in the corner when nothing is reserved", () => {
        expect(clearanceAbove(AREA, [], BUTTON)).toBe(16);
    });

    it("climbs above a composer that runs the width of the pane", () => {
        // A 60-tall box across the bottom: the control clears its top with the gap.
        expect(clearanceAbove(AREA, [box(0, 740, 1000, 800)], BUTTON)).toBe(72);
    });

    it("stays in the corner beside a composer that does not reach it", () => {
        // The same box, but capped at 800 wide — the corner it does not occupy is still the shell's.
        expect(clearanceAbove(AREA, [box(0, 740, 800, 800)], BUTTON)).toBe(16);
    });

    it("clears the taller of two boxes it touches", () => {
        const composer = box(0, 740, 1000, 800);
        const banner = box(600, 700, 1000, 740);
        // Climbing over the composer lands on the banner, so it climbs again.
        expect(clearanceAbove(AREA, [composer, banner], BUTTON)).toBe(112);
    });

    it("ignores what is beside it rather than under it", () => {
        expect(clearanceAbove(AREA, [box(0, 0, 200, 800)], BUTTON)).toBe(16);
    });

    it("ignores what is above it", () => {
        expect(clearanceAbove(AREA, [box(0, 0, 1000, 200)], BUTTON)).toBe(16);
    });

    it("measures against the pane, not the window", () => {
        const offset: ReservedBox = { top: 100, right: 1500, bottom: 900, left: 500 };
        expect(clearanceAbove(offset, [box(500, 840, 1500, 900)], BUTTON)).toBe(72);
    });

    it("gives up rather than climbing for ever", () => {
        // A stack of boxes taller than any sane pane: the loop is bounded, and what it returns is a
        // number the caller can still use.
        const stack = Array.from({ length: 40 }, (_, index) => box(0, 760 - index * 50, 1000, 800 - index * 50));
        expect(clearanceAbove(AREA, stack, BUTTON)).toBeGreaterThan(300);
    });
});

/**
 * **A reservation is a write, and a write only** (reported 2026-09-04: "note completely breaks when I
 * open two agent chats split screen", a `RangeError: Maximum call stack size exceeded` out of Vue's
 * scheduler).
 *
 * `reserveSpace` is called from plugin components, and one of them — the agent's composer — calls it
 * from inside a `watchPostEffect`, because the element to reserve is a template ref that may arrive
 * after the first run. Everything a reactive effect *reads* becomes a dependency of it, so a
 * registration that read its own list made every reserving effect depend on the registry it was
 * writing to.
 *
 * With one such effect on screen nothing happens: Vue does not re-queue a job that triggered itself.
 * With **two** — two agent chats side by side — each one's registration invalidates the other's, for
 * ever: flush, cleanup, re-reserve, flush. The stack was 120 frames of `flushJobs` calling itself and
 * the plugin was torn down by its own error boundary.
 *
 * So the invariant is stated here rather than in the caller, because the caller cannot see it: nothing
 * in this module may be read while registering or releasing. The `generation` counter is set from a
 * plain number and the list is a plain array; only {@link reservedBoxes} reads, and it only reads.
 */
describe("reserveSpace", () => {
    it("does not make a reactive effect that registers depend on the registry", async () => {
        const observed: unknown[] = [];
        const previous = globalThis.ResizeObserver;
        globalThis.ResizeObserver = class {
            observe(element: unknown): void {
                observed.push(element);
            }
            unobserve(): void {}
            disconnect(): void {}
        } as unknown as typeof ResizeObserver;

        const scope = effectScope();
        const runs = [0, 0];
        try {
            scope.run(() => {
                for (const which of [0, 1]) {
                    const element = { id: which } as unknown as HTMLElement;
                    watchPostEffect((onCleanup) => {
                        runs[which] += 1;
                        // The runaway is unbounded, so the guard is what keeps a failure a failure
                        // rather than a hung run: stop asking once the answer is obviously no.
                        if (runs[which] > 20) {
                            return;
                        }
                        onCleanup(reserveSpace(element));
                    });
                }
            });
            for (let tick = 0; tick < 5; tick += 1) {
                await nextTick();
            }
        } finally {
            scope.stop();
            globalThis.ResizeObserver = previous;
        }

        // Once each: the element never changed, so there was nothing to re-reserve.
        expect(runs).toEqual([1, 1]);
        expect(observed).toHaveLength(2);
    });
});
