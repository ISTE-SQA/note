import { describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { AccessSweep } from "../src/store/access-sweep.js";

/**
 * The reconnect's access sweep (M7's offline half, the 2026-09-17 review; ADR 0195).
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
