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
        // The phase is the headline now: it used to sit under a section already titled "Copying
        // from the server", below a second "Copying from the server." saying nothing.
        expect(status?.headline).toMatch(/list of everything this account can read/);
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
            { now: Date.parse("2026-09-08T10:30:05.000Z") }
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
            { now: Date.parse("2026-09-08T10:30:00.000Z") }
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

/**
 * The two queues, as one claim (ADR 0140).
 *
 * The rows arrive over the container push and the bytes over the file push, and the rows finish
 * first. Reported separately — a sentence about the rows above a line about the files — the panel
 * said "Finished — everything this account can read is on this machine" over a file queue that was
 * still hundreds deep, which is the state somebody then opens a PDF in and gets a 503.
 */
const finished: BackfillProgress = {
    ...idle,
    state: "done",
    containers: 12,
    discovered: 12,
    bytes: 3_400_000,
    finishedAt: "2026-09-08T10:30:00.000Z"
};

describe("the copy is both halves", () => {
    it("does not call it finished while the files are still coming", () => {
        const status = describeCopy(finished, { files: { copied: 40, waiting: 812, bytes: 1_000_000 } });
        expect(status?.stage).toBe("copying");
        expect(status?.moving).toBe(true);
        expect(status?.headline).not.toMatch(/Finished/);
        expect(status?.headline).toMatch(/812 files are still on the way/);
    });

    it("draws a bar for the files that are still coming, and none for the rows that are done", () => {
        const status = describeCopy(finished, { files: { copied: 40, waiting: 60, bytes: 1_000_000 } });
        expect(status?.bars.map((bar) => bar.kind)).toEqual(["files"]);
        expect(status?.bars[0]).toMatchObject({ count: "40 of 100", percent: 40 });
    });

    it("draws both bars while both are moving", () => {
        const status = describeCopy(
            { ...idle, state: "running", containers: 30, discovered: 120 },
            { files: { copied: 5, waiting: 15, bytes: 100 } }
        );
        expect(status?.bars.map((bar) => bar.kind)).toEqual(["containers", "files"]);
        expect(status?.bars[0]).toMatchObject({ count: "30 of 120", percent: 25 });
    });

    it("says finished, and says it about both, once the files are here too", () => {
        const status = describeCopy(finished, {
            files: { copied: 96, waiting: 0, bytes: 1_000_000 },
            now: Date.parse("2026-09-08T10:30:05.000Z")
        });
        expect(status?.stage).toBe("done");
        expect(status?.moving).toBe(false);
        expect(status?.headline).toMatch(/files and all/);
        expect(status?.detail).toContain("96 files came with them");
        // Nothing is moving, so there is no bar to leave at 100%.
        expect(status?.bars).toEqual([]);
    });

    /**
     * An installed main process older than the file push sends no `files` at all. The rule is that
     * the shell renders that as an admission — a silence here reads as a yes about the half that
     * decides whether a copied container can be opened.
     */
    it("admits it cannot speak for the files in an app too old to report them", () => {
        const status = describeCopy(finished, { now: Date.parse("2026-09-08T10:30:05.000Z") });
        expect(status?.stage).toBe("done");
        expect(status?.headline).toMatch(/as far as its containers go/);
        expect(status?.detail).toMatch(/too old to say whether their files came/);
    });
});

/**
 * The two states that were reported as "wtf" on 2026-09-09, from a real first copy.
 *
 * Both came from treating an instantaneous number as a total: `discovered` as "how many there are",
 * and `waiting` as "how many are left". Neither is that.
 */
describe("numbers that are not totals", () => {
    it("draws a real bar from the server's total", () => {
        // 10111 rows in, and the server has said the account can read 40000. The first number this
        // panel has ever had that is not a count of what already happened.
        const status = describeCopy({
            ...idle,
            state: "running",
            phase: "walking",
            containers: 10_111,
            discovered: 10_111,
            total: 40_000
        });
        const rows = status?.bars.find((bar) => bar.kind === "containers");
        expect(rows?.count).toBe("10111 of 40000");
        expect(rows?.percent).toBe(25);
    });

    it("prefers the total over `discovered`, which is only what has been heard of", () => {
        const status = describeCopy({
            ...idle,
            state: "running",
            containers: 100,
            discovered: 120,
            total: 1000
        });
        expect(status?.bars.find((bar) => bar.kind === "containers")).toMatchObject({
            count: "100 of 1000",
            percent: 10
        });
    });

    it("does not draw a full bar over a first copy that has barely started", () => {
        // Exactly what `Backfill.initial` reports (ADR 0136): both counters are `all.length`.
        const status = describeCopy({
            ...idle,
            state: "running",
            phase: "walking",
            containers: 10_111,
            discovered: 10_111
        });
        const rows = status?.bars.find((bar) => bar.kind === "containers");
        expect(rows).toBeDefined();
        // No denominator is known, so no ratio is claimed — and certainly not 100%.
        expect(rows?.percent).toBeUndefined();
        expect(rows?.count).toBe("10111 copied so far");
    });

    it("draws a ratio once something is genuinely known to be ahead", () => {
        const status = describeCopy({ ...idle, state: "running", containers: 30, discovered: 120 });
        const rows = status?.bars.find((bar) => bar.kind === "containers");
        expect(rows?.count).toBe("30 of 120");
        expect(rows?.percent).toBe(25);
    });

    /**
     * `waiting` is a queue depth. It is zero every time the queue drains before the next batch of
     * listings arrives, and hanging the row on it made the files bar blink out and then vanish.
     *
     * **And the track goes with the row** (2026-09-09). Leaving the count and dropping the bar was
     * the first answer to this and it was reported again the same way — "the files progress bar still
     * disappeared, even though the copying the contents is still doing sth" — because a gap where a
     * bar was reads as the file copy having stopped, whatever the line beside it says. The rule is
     * that a bar goes when the sync is finished and at no other time; what stops a full one meaning
     * "done" is the count, which says the rest come with the containers.
     */
    it("keeps the files row and its bar when the queue is momentarily empty mid-copy", () => {
        const status = describeCopy(
            { ...idle, state: "running", containers: 30, discovered: 120 },
            { files: { copied: 852, waiting: 0, bytes: 9_000_000 } }
        );
        const filesBar = status?.bars.find((bar) => bar.kind === "files");
        expect(filesBar).toBeDefined();
        expect(filesBar?.count).toBe("852 here — more come with the containers");
        expect(filesBar?.percent).toBe(100);
    });

    it("says the walk is on a batch, not on one container that is taking twenty seconds", () => {
        const status = describeCopy({
            ...idle,
            state: "running",
            phase: "walking",
            containers: 200,
            discovered: 900,
            current: { id: "d", title: "Delta" }
        });
        expect(status?.detail).toContain("batch");
        expect(status?.detail).toContain("Delta");
        // The phase is the headline; it used to be repeated under a section of the same name.
        expect(status?.headline).toMatch(/list of everything this account can read/);
    });
});
