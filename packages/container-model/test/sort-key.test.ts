import { describe, expect, it } from "vitest";
import { appendAfter, between, betweenMany } from "../src/sort-key.js";

/**
 * The sort keys themselves, pinned.
 *
 * A key is not a private detail of this module: it is written into `container.sort_key`, into every
 * tree document, and into every desktop copy, and it is compared across a server, a browser and an
 * installed app that may each be running a different version of `fractional-indexing`. A dependency
 * update that generated keys of another shape would still sort correctly within one process and
 * would interleave wrongly with every key already stored — which no other test here would notice.
 *
 * `fractional-indexing` 4.0 is the reason this exists: it changed the integer-head alphabet for a
 * caller that passes `digits`. This module never does, and these are the classic keys it has always
 * produced (checked identical across 3.2, 3.4 and 4.0 on 2026-09-27). If this test fails after an
 * update, the update changes stored data and needs a decision, not a new snapshot.
 */
describe("sort keys", () => {
    it("are the classic base-62 keys, integer head first", () => {
        expect(between()).toBe("a0");
        expect(appendAfter("a0")).toBe("a1");
        expect(appendAfter(null)).toBe("a0");
        expect(between(null, "a0")).toBe("Zz");
        expect(between("a0", "a1")).toBe("a0V");
        expect(between("Zz", "a0")).toBe("ZzV");
    });

    it("are the same keys in bulk", () => {
        expect(betweenMany(null, null, 5)).toEqual(["a0", "a1", "a2", "a3", "a4"]);
        expect(betweenMany("a0", "a1", 3)).toEqual(["a0G", "a0V", "a0l"]);
    });

    it("roll the integer head over the way stored keys expect", () => {
        let key: string | null = null;
        for (let i = 0; i < 100; i += 1) {
            key = appendAfter(key);
        }
        expect(key).toBe("b0b");
    });
});
