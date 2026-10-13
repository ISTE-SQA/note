import { describe, expect, it } from "vitest";
import { forgetReads, sharedRead } from "../src/lib/shared-read";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => (resolve = done));
    return { promise, resolve };
}

describe("sharedRead", () => {
    it("answers two callers at once with one read", async () => {
        let reads = 0;
        const first = deferred<number>();
        const read = (): Promise<number> => (reads++, first.promise);
        const a = sharedRead("q:one", read, (value) => value);
        const b = sharedRead("q:one", read, (value) => value);
        first.resolve(1);
        expect(await Promise.all([a, b])).toEqual([1, 1]);
        expect(reads).toBe(1);
    });

    it("asks again after a change has let go of the read in flight", async () => {
        const before = deferred<string>();
        const stale = sharedRead(
            "children:p:500",
            () => before.promise,
            (value) => value
        );
        forgetReads("children:p:");
        const fresh = sharedRead(
            "children:p:500",
            async () => "after",
            (value) => value
        );
        before.resolve("before");
        expect(await stale).toBe("before");
        expect(await fresh).toBe("after");
    });

    it("keeps reads of other levels", async () => {
        let reads = 0;
        const other = deferred<string>();
        const read = (): Promise<string> => (reads++, other.promise);
        const a = sharedRead("children:other:500", read, (value) => value);
        forgetReads("children:p:");
        const b = sharedRead("children:other:500", read, (value) => value);
        other.resolve("x");
        await Promise.all([a, b]);
        expect(reads).toBe(1);
    });
});
