import { describe, expect, it } from "vitest";
import { describeCopy, type BackfillProgress } from "@/lib/offline";

/**
 * What the offline panel *says* about a pass (ADR 0041).
 *
 * The sentences are the feature here, which is why they are a function rather than a template. Two
 * states used to produce no sentence at all — a pass in the seconds before its first answer, and a
 * pass that has finished — so the panel showed a heading and a bar and nothing else, and "a full
 * progress bar" was the entire report a completed copy gave.
 */
const idle: BackfillProgress = {
    state: "idle",
    containers: 0,
    discovered: 0,
    requests: 0,
    skipped: 0,
    bytes: 0
};

describe("what the panel says about the copy", () => {
    it("says nothing has been copied yet, rather than nothing at all", () => {
        const status = describeCopy(idle);
        expect(status?.stage).toBe("never");
        expect(status?.moving).toBe(false);
        expect(status?.headline).toMatch(/Nothing has been copied yet/);
    });

    it("says it is starting, in the seconds before the first answer comes back", () => {
        // Exactly what `Backfill.start` reports: running, and every counter still at zero. This is
        // the moment after somebody chooses "Everything", and it used to draw an empty space.
        const status = describeCopy({ ...idle, state: "running", startedAt: new Date().toISOString() });
        expect(status?.stage).toBe("starting");
        expect(status?.moving).toBe(true);
        expect(status?.label).toBe("starting…");
        expect(status?.headline).toMatch(/^Starting/);
    });

    it("stops saying it is starting as soon as anything has been discovered", () => {
        const status = describeCopy({ ...idle, state: "running", discovered: 40, phase: "walking" });
        expect(status?.stage).toBe("copying");
        expect(status?.detail).toMatch(/Walking the tree/);
    });

    it("names the container it is on, when the app is new enough to say", () => {
        const status = describeCopy({
            ...idle,
            state: "running",
            containers: 3,
            discovered: 40,
            phase: "walking",
            current: { id: "x", title: "Invoices" }
        });
        expect(status?.detail).toContain("“Invoices”");
    });

    it("says it is finished, and does not leave a bar to say it", () => {
        const status = describeCopy(
            {
                ...idle,
                state: "done",
                containers: 12,
                discovered: 12,
                bytes: 3_400_000,
                finishedAt: "2026-09-08T10:30:00.000Z"
            },
            Date.parse("2026-09-08T10:30:05.000Z")
        );
        expect(status?.stage).toBe("done");
        // The whole point: nothing is moving, so the panel draws a sentence instead of a full bar.
        expect(status?.moving).toBe(false);
        expect(status?.label).toBe("up to date");
        expect(status?.headline).toMatch(/Finished — everything this account can read is on this machine/);
        expect(status?.detail).toContain("12 containers");
        expect(status?.detail).toContain("3.4 MB");
    });

    it("says a pass that found nothing found nothing, rather than reporting zero containers", () => {
        const status = describeCopy({ ...idle, state: "done", finishedAt: "2026-09-08T10:30:00.000Z" });
        expect(status?.detail).toMatch(/Nothing had changed/);
    });

    it("counts down a pass that is waiting out the server's budget", () => {
        const status = describeCopy(
            {
                ...idle,
                state: "waiting",
                containers: 900,
                discovered: 9000,
                message: "Waiting for the server's limit.",
                resumesAt: "2026-09-08T10:30:38.000Z"
            },
            Date.parse("2026-09-08T10:30:00.000Z")
        );
        expect(status?.stage).toBe("waiting");
        // Still moving: a pass sitting out a rate limit has not stopped, and the bar stays.
        expect(status?.moving).toBe(true);
        expect(status?.detail).toBe("Resuming in 38s.");
    });

    it("tells a pass that stopped part way from a machine that has never copied", () => {
        // Both are `idle`. The difference is that one of them has been somewhere.
        const stopped = describeCopy({
            ...idle,
            containers: 400,
            finishedAt: "2026-09-08T10:30:00.000Z",
            message: "Stopped. It carries on from here next time."
        });
        expect(stopped?.stage).toBe("stopped");
        expect(stopped?.headline).toMatch(/carries on from here/);
        expect(stopped?.detail).toMatch(/400 containers.* arrived before it stopped/);
        expect(describeCopy(idle)?.stage).toBe("never");
    });

    it("carries a failure's own message rather than a generic one", () => {
        const status = describeCopy({ ...idle, state: "failed", message: "The server refused the token." });
        expect(status?.stage).toBe("failed");
        expect(status?.headline).toBe("The server refused the token.");
    });

    it("has nothing to say about an installation that keeps nothing", () => {
        expect(describeCopy(undefined)).toBeUndefined();
    });
});
