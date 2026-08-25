import { batchLoader } from "../src/lib/batch.js";
import { describe, expect, it } from "vitest";

/**
 * One request per screen, not one per row (ADR 0059).
 *
 * A plugin's search row is its own Vue application in its own shadow root, so twenty of them ask for
 * twenty containers with nothing between them that knows they are the same list. What is tested here
 * is that this knows.
 */

describe("loading in batches", () => {
    it("asks once for everything queued in the same tick", async () => {
        const calls: string[][] = [];
        const load = batchLoader(async (ids) => {
            calls.push(ids);
            return new Map(ids.map((id) => [id, id.toUpperCase()]));
        });

        const answers = await Promise.all([load("a"), load("b"), load("c")]);

        expect(answers).toEqual(["A", "B", "C"]);
        expect(calls).toEqual([["a", "b", "c"]]);
    });

    it("asks once for an id two rows want", async () => {
        const calls: string[][] = [];
        const load = batchLoader(async (ids) => {
            calls.push(ids);
            return new Map(ids.map((id) => [id, id]));
        });

        await Promise.all([load("a"), load("a"), load("b")]);

        expect(calls).toEqual([["a", "b"]]);
    });

    it("remembers, so a re-render costs nothing", async () => {
        const calls: string[][] = [];
        const load = batchLoader(async (ids) => {
            calls.push(ids);
            return new Map(ids.map((id) => [id, id]));
        });

        await load("a");
        await load("a");

        expect(calls).toHaveLength(1);
    });

    it("remembers an absence too", async () => {
        let asked = 0;
        const load = batchLoader(async () => {
            asked += 1;
            return new Map<string, string>();
        });

        // A container this person may not read will not become readable while the list is on screen,
        // and asking again per render would be a request per frame for something that is not there.
        expect(await load("hidden")).toBeUndefined();
        expect(await load("hidden")).toBeUndefined();
        expect(asked).toBe(1);
    });

    it("lets the next tick ask again after a failure", async () => {
        let asked = 0;
        const load = batchLoader(async (ids) => {
            asked += 1;
            if (asked === 1) {
                throw new Error("offline");
            }
            return new Map(ids.map((id) => [id, id]));
        });

        expect(await load("a")).toBeUndefined();
        expect(await load("a")).toBe("a");
        expect(asked).toBe(2);
    });
});
