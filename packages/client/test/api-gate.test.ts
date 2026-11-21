import { describe, expect, it } from "vitest";
import { Gate } from "@/lib/api";

describe("the housekeeping gate", () => {
    it("runs at most its limit at once, and the rest in order as each finishes", async () => {
        const gate = new Gate(2);
        const started: number[] = [];
        const release: (() => void)[] = [];
        const runs = [0, 1, 2, 3].map((index) =>
            gate.run(
                () =>
                    new Promise<number>((resolve) => {
                        started.push(index);
                        release[index] = () => resolve(index);
                    })
            )
        );
        await Promise.resolve();
        expect(started).toEqual([0, 1]);

        release[0]?.();
        await runs[0];
        await Promise.resolve();
        expect(started).toEqual([0, 1, 2]);

        release[1]?.();
        release[2]?.();
        await Promise.all([runs[1], runs[2]]);
        await Promise.resolve();
        expect(started).toEqual([0, 1, 2, 3]);
        release[3]?.();
        expect(await Promise.all(runs)).toEqual([0, 1, 2, 3]);
    });

    it("lets the next one through when a run fails", async () => {
        const gate = new Gate(1);
        const failed = gate.run(() => Promise.reject(new Error("no")));
        const next = gate.run(() => Promise.resolve("ran"));
        await expect(failed).rejects.toThrow("no");
        expect(await next).toBe("ran");
    });
});
