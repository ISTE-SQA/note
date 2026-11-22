import { getHeapStatistics } from "node:v8";
import type { Logger } from "@note/plugin-sdk-server";

/**
 * **What the mirror was doing when its heap filled** (2026-10-24).
 *
 * The service died once on cluster6, seven minutes after the v1.0.42 rollout, with V8's
 * `Reached heap limit` at 382 MB. All that is left of such a death is the log, and V8's own report
 * names no JavaScript: the stack is "Unavailable" by the time it runs. So nothing could say which
 * room, which phase or which request was being worked on, and the guess written down at the time
 * (pictures buffered whole) is one the heap limit cannot even see: a picture's bytes are an
 * `ArrayBuffer`, held outside the heap that limit governs. 480 MB of them fit under a 64 MB limit.
 *
 * Two halves. {@link doing} leaves a breadcrumb at each step worth naming, and {@link watchHeap}
 * says, once per threshold crossed on the way up, how full the heap is and what the last steps were.
 * A death after that leaves those lines just above V8's.
 */

const KEPT = 12;
const steps: { at: number; step: string }[] = [];

/** A step of the mirror's work, for {@link watchHeap} to name if the heap fills during it. */
export function doing(step: string): void {
    steps.push({ at: Date.now(), step });
    if (steps.length > KEPT) {
        steps.shift();
    }
}

/** Fractions of the heap limit worth a line, lowest first. */
const THRESHOLDS = [0.5, 0.7, 0.85];
/** How far back under a threshold the heap has to fall before crossing it is news again. */
const HYSTERESIS = 0.1;

export interface HeapStats {
    used: number;
    limit: number;
}

/**
 * Warns when the service's heap gets close to its limit, checked on an interval; `check` runs one now
 * and `stop` ends it.
 */
export function watchHeap(
    logger: Pick<Logger, "warn">,
    options: { everyMs?: number; stats?: () => HeapStats; now?: () => number } = {}
): { check(): void; stop(): void } {
    const stats =
        options.stats ??
        ((): HeapStats => {
            const heap = getHeapStatistics();
            return { used: heap.used_heap_size, limit: heap.heap_size_limit };
        });
    const now = options.now ?? Date.now;
    const reported = new Set<number>();
    const mb = (bytes: number): number => Math.round(bytes / 1048576);
    const check = (): void => {
        const { used, limit } = stats();
        const share = used / limit;
        for (const threshold of THRESHOLDS) {
            if (share < threshold - HYSTERESIS) {
                reported.delete(threshold);
            }
        }
        const crossed = THRESHOLDS.filter((threshold) => share >= threshold && !reported.has(threshold)).at(-1);
        if (crossed === undefined) {
            return;
        }
        for (const threshold of THRESHOLDS) {
            if (threshold <= crossed) {
                reported.add(threshold);
            }
        }
        const at = now();
        const trail = steps.map(({ at: when, step }) => `${Math.round((at - when) / 1000)}s ago: ${step}`).join("; ");
        logger.warn(
            `heap at ${Math.round(share * 100)}% of its ${mb(limit)} MB limit (${mb(used)} MB used); ` +
                `the last steps, newest last — ${trail || "none recorded"}`
        );
    };
    const timer = setInterval(check, options.everyMs ?? 1000);
    timer.unref();
    return {
        check,
        stop() {
            clearInterval(timer);
        }
    };
}
