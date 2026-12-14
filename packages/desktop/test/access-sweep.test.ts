import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

function sweeper(
    options: { mode?: "nothing" | "recent"; answered?: boolean; now?: () => number; online?: () => boolean } = {}
) {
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
        ...(options.now && { now: options.now }),
        ...(options.online && { online: options.online })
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

    /*
     * M10 (the 14 December review): a reconnect inside the interval used to be dropped, so a share
     * withdrawn during a short blip just after a sweep stayed readable until some later welcome.
     */
    describe("inside the interval", () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });
        afterEach(() => {
            vi.useRealTimers();
        });

        it("is swept once the interval has passed, rather than not at all", async () => {
            const { sweep, calls } = sweeper({ now: () => Date.now() });
            await sweep.connected();
            await vi.advanceTimersByTimeAsync(20_000);
            await sweep.connected();
            expect(calls.verified).toHaveLength(1);
            await vi.advanceTimersByTimeAsync(39_000);
            expect(calls.verified).toHaveLength(1);
            await vi.advanceTimersByTimeAsync(1_000);
            expect(calls.verified).toHaveLength(2);
        });

        it("owes one sweep however many times it reconnects meanwhile", async () => {
            const { sweep, calls } = sweeper({ now: () => Date.now() });
            await sweep.connected();
            for (let blip = 0; blip < 10; blip += 1) {
                await vi.advanceTimersByTimeAsync(1_000);
                await sweep.connected();
            }
            await vi.advanceTimersByTimeAsync(5 * 60_000);
            expect(calls.verified).toHaveLength(2);
        });

        it("owes nothing once the copy has closed", async () => {
            const { sweep, calls } = sweeper({ now: () => Date.now() });
            await sweep.connected();
            await vi.advanceTimersByTimeAsync(1_000);
            await sweep.connected();
            sweep.stop();
            await vi.advanceTimersByTimeAsync(5 * 60_000);
            expect(calls.verified).toHaveLength(1);
        });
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
 * A walk pass that finished (2026-12-14). Behind a proxy that refuses WebSockets there is never a
 * welcome, so a sweep tied only to one never ran, and a revoke made while the machine was away stayed
 * readable in its copy for as long as the proxy stood. The walk reaches the server over HTTP there.
 */
describe("a walk pass ending", () => {
    it("sweeps when there is no socket", async () => {
        const { sweep, calls } = sweeper({ online: () => false });
        await sweep.walked();
        expect(calls.shares).toBe(1);
        expect(calls.verified).toEqual([["a", "b"]]);
    });

    it("does nothing while the socket is up, because the welcome swept and a revoke since is pushed", async () => {
        const { sweep, calls } = sweeper({ online: () => true });
        await sweep.walked();
        expect(calls).toEqual({ shares: 0, verified: [] });
    });

    it("shares the interval with the welcome, so a reconnect just after a pass does not sweep twice", async () => {
        let clock = 1_000;
        let online = false;
        const { sweep, calls } = sweeper({ now: () => clock, online: () => online });
        await sweep.walked();
        clock += 5_000;
        online = true;
        await sweep.connected();
        expect(calls.verified).toHaveLength(1);
    });
});

/**
 * The server answering over HTTP while the socket is down (2026-12-14). Outside "Everything" there is
 * no walk, so behind a proxy that refuses WebSockets nothing ever swept, and a container this account
 * lost access to stayed in the copy.
 */
describe("an answer over HTTP with no socket", () => {
    it("sweeps once the socket has been down a while, not on the first answer of a reconnect", async () => {
        let clock = 1_000;
        const { sweep, calls } = sweeper({ now: () => clock, online: () => false });
        await sweep.answered();
        clock += 30_000;
        await sweep.answered();
        // Within the grace: the welcome is likely a moment away and sweeps itself.
        expect(calls.shares).toBe(0);
        clock += 30_000;
        await sweep.answered();
        expect(calls.shares).toBe(1);
        expect(calls.verified).toEqual([["a", "b"]]);
    });

    it("does nothing while the socket is up, and counts the grace again from when it goes down", async () => {
        let clock = 1_000;
        let online = false;
        const { sweep, calls } = sweeper({ now: () => clock, online: () => online });
        await sweep.answered();
        clock += 50_000;
        online = true;
        await sweep.answered();
        online = false;
        clock += 50_000;
        await sweep.answered();
        expect(calls).toEqual({ shares: 0, verified: [] });
    });

    it("tries at most once per interval, even when the server refuses the sweep", async () => {
        let clock = 1_000;
        const { sweep, calls } = sweeper({ now: () => clock, online: () => false, answered: false });
        await sweep.answered();
        clock += 60_000;
        // The window's probe answers every few seconds; a refused sweep must not follow each one.
        for (let tick = 0; tick < 10; tick += 1) {
            await sweep.answered();
            clock += 4_000;
        }
        expect(calls.verified).toHaveLength(1);
        clock += 60_000;
        await sweep.answered();
        expect(calls.verified).toHaveLength(2);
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
