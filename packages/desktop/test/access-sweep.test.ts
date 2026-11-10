import { describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { AccessSweep } from "../src/store/access-sweep.js";

/**
 * The reconnect's access sweep (M7's offline half, the 2026-09-17 review; ADR 0103).
 *
 * A revoke or a move made while this machine was closed is pushed to nobody: the feed reports only
 * what was destroyed, and a revoke destroys nothing. So a welcome asks — once per connection, and not
 * more often than the interval, because a flapping network is one sweep and not one per reconnect.
 */
const log = createLogger({ level: "error", console: false });

function sweeper(options: { mode?: "nothing" | "recent"; answered?: boolean; now?: () => number } = {}) {
    const calls = { shares: 0, verified: [] as string[][] };
    const sweep = new AccessSweep({
        wanted: () => (options.mode ?? "recent") !== "nothing",
        shares: async () => {
            calls.shares += 1;
        },
        held: async () => ["a", "b"],
        verify: async (ids) => {
            calls.verified.push([...ids]);
            return options.answered ?? true;
        },
        log,
        intervalMs: 60_000,
        ...(options.now && { now: options.now })
    });
    return { sweep, calls };
}

describe("a connection being welcomed", () => {
    it("reconciles shares and asks about every held row this account does not own", async () => {
        const { sweep, calls } = sweeper();
        await sweep.connected();
        expect(calls.shares).toBe(1);
        expect(calls.verified).toEqual([["a", "b"]]);
    });

    it("sweeps once however often the socket reconnects", async () => {
        let clock = 1_000;
        const { sweep, calls } = sweeper({ now: () => clock });
        await sweep.connected();
        clock += 5_000;
        await sweep.connected();
        expect(calls.verified).toHaveLength(1);

        // And again once the interval has passed, because the machine may have been away in between.
        clock += 60_000;
        await sweep.connected();
        expect(calls.verified).toHaveLength(2);
    });

    it("tries again on the next connection when the server could not be reached", async () => {
        let clock = 1_000;
        const { sweep, calls } = sweeper({ answered: false, now: () => clock });
        await sweep.connected();
        clock += 100;
        await sweep.connected();
        // A sweep that got no answer is not a sweep: nothing was checked and nothing was forgotten.
        expect(calls.verified).toHaveLength(2);
    });

    it("does nothing at all for a copy that keeps nothing", async () => {
        const { sweep, calls } = sweeper({ mode: "nothing" });
        await sweep.connected();
        expect(calls).toEqual({ shares: 0, verified: [] });
    });
});

/**
 * This account's own rows (2026-11-10). A hard delete before the server wrote tombstones was never
 * announced to a machine that was closed, so a sent chat draft stayed in one app's copy as "Sending…"
 * for seven weeks. Own rows are asked about too — rarely, with the time kept across launches, and
 * never one the outbox still owes the server.
 */
describe("this account's own rows", () => {
    function ownSweeper(options: { checkedAt?: number; owed?: string[]; answered?: boolean; now: () => number }) {
        const stored: { at: number | undefined } = { at: options.checkedAt };
        const verified: string[][] = [];
        const sweep = new AccessSweep({
            wanted: () => true,
            shares: async () => undefined,
            held: async () => ["shared"],
            verify: async (ids) => {
                verified.push([...ids]);
                return ids.includes("shared") ? true : (options.answered ?? true);
            },
            owned: async () => ["mine-1", "draft-made-offline", "mine-2"],
            owed: () => new Set(options.owed ?? []),
            ownCheckedAt: { read: () => stored.at, write: (at) => (stored.at = at) },
            log,
            intervalMs: 60_000,
            ownIntervalMs: 7 * 86_400_000,
            now: options.now
        });
        return { sweep, verified, stored };
    }

    it("are asked about on the first connection of a copy that has never checked them", async () => {
        const { sweep, verified, stored } = ownSweeper({ now: () => 5_000 });
        await sweep.connected();
        expect(verified).toEqual([["shared"], ["mine-1", "draft-made-offline", "mine-2"]]);
        expect(stored.at).toBe(5_000);
    });

    it("leave out anything the outbox still has for them", async () => {
        const { sweep, verified } = ownSweeper({ owed: ["draft-made-offline"], now: () => 5_000 });
        await sweep.connected();
        expect(verified[1]).toEqual(["mine-1", "mine-2"]);
    });

    it("are not asked about again until the interval has passed, across launches", async () => {
        let clock = 10 * 86_400_000;
        const { sweep, verified } = ownSweeper({ checkedAt: clock - 86_400_000, now: () => clock });
        await sweep.connected();
        expect(verified).toEqual([["shared"]]);

        clock += 7 * 86_400_000;
        await sweep.connected();
        expect(verified.at(-1)).toEqual(["mine-1", "draft-made-offline", "mine-2"]);
    });

    it("keep no time when the server could not be reached, so the next connection asks again", async () => {
        const { sweep, stored } = ownSweeper({ answered: false, now: () => 5_000 });
        await sweep.connected();
        expect(stored.at).toBeUndefined();
    });
});
