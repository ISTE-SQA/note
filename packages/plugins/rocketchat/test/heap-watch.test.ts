import { doing, watchHeap } from "../service/heap-watch.js";
import { describe, expect, it } from "vitest";

describe("watchHeap", () => {
    it("says once per threshold crossed, with the steps before it, and again only after falling back", () => {
        const lines: string[] = [];
        let used = 0;
        const watch = watchHeap(
            { warn: (message) => lines.push(message) },
            { everyMs: 1_000_000, stats: () => ({ used, limit: 400 * 1048576 }), now: () => 10_000 }
        );
        try {
            doing("listing server s1");
            doing("reading new messages in general");

            used = 100 * 1048576;
            watch.check();
            expect(lines).toEqual([]);

            used = 210 * 1048576;
            watch.check();
            watch.check();
            expect(lines).toHaveLength(1);
            expect(lines[0]).toMatch(/^heap at 53% of its 400 MB limit \(210 MB used\)/);
            expect(lines[0]).toContain("reading new messages in general");

            // Straight past two thresholds: one line, for the higher.
            used = 360 * 1048576;
            watch.check();
            expect(lines).toHaveLength(2);
            expect(lines[1]).toMatch(/^heap at 90%/);

            // Under 85% but not by the margin: not news.
            used = 320 * 1048576;
            watch.check();
            used = 350 * 1048576;
            watch.check();
            expect(lines).toHaveLength(2);

            // Fallen well back, then up again.
            used = 100 * 1048576;
            watch.check();
            used = 290 * 1048576;
            watch.check();
            expect(lines).toHaveLength(3);
            expect(lines[2]).toMatch(/^heap at 73%/);
        } finally {
            watch.stop();
        }
    });
});
