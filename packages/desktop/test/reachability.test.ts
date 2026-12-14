import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import type { OriginOptions } from "../src/origin.js";
import { Reachability, firstByteMs } from "../src/origin/reachability.js";

/**
 * What counts as offline (2026-11-27: "even rather high latencies and low bandwidth should still count
 * as online"). A missed deadline is a slow link until it happens twice in a row; a refusal is not
 * slowness and counts at once.
 */

const log = createLogger({ level: "error", console: false });
const options = { log } as unknown as OriginOptions;
const probe = new URL("http://note.test/api/health");
const listing = new URL("http://note.test/api/containers/roots");
const timeout = (): Error => Object.assign(new Error("aborted"), { name: "AbortError" });

describe("the origin deciding the server is gone", () => {
    it("does not on one missed deadline, and does on a second in a row", () => {
        const reach = new Reachability(options);
        reach.failed(probe, 8_000, timeout());
        expect(reach.seemsOffline()).toBe(false);
        // It does stop making a person wait the full deadline again.
        expect(reach.deadlineFor(listing)).toBeLessThan(firstByteMs);

        reach.failed(probe, 8_000, timeout());
        expect(reach.seemsOffline()).toBe(true);
    });

    it("starts counting again after any answer", () => {
        const reach = new Reachability(options);
        reach.failed(probe, 8_000, timeout());
        reach.reached();
        reach.failed(probe, 8_000, timeout());
        expect(reach.seemsOffline()).toBe(false);
    });

    it("counts a refused connection at once", () => {
        const reach = new Reachability(options);
        reach.failed(probe, 8_000, Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }));
        expect(reach.seemsOffline()).toBe(true);
    });

    it("counts a slow handshake as slowness, not a refusal", () => {
        const reach = new Reachability(options);
        reach.failed(
            probe,
            8_000,
            Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } })
        );
        expect(reach.seemsOffline()).toBe(false);
    });

    it("learns nothing from a request it cut off early", () => {
        const reach = new Reachability(options);
        reach.failed(listing, 4_000, new TypeError("fetch failed"));
        expect(reach.seemsOffline()).toBe(false);
    });
});

/**
 * An answer is also what starts the access sweep on a machine whose socket never connects
 * (2026-12-14): without a walk, nothing else there reaches the server on a schedule.
 */
describe("the origin hearing from the server", () => {
    it("says so to whoever asked to be told, beside the gateway", () => {
        const told: string[] = [];
        const reach = new Reachability({
            log,
            gateway: { serverAnswered: () => told.push("gateway") },
            serverReached: () => told.push("sweep")
        } as unknown as OriginOptions);
        reach.reached();
        expect(told).toEqual(["gateway", "sweep"]);
    });
});
