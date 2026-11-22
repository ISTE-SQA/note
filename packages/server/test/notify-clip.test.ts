import { clip } from "../src/workflows/runner/nodes.js";
import { describe, expect, it } from "vitest";

/** A Notify step's title and body are bounded, and the bound must not cut a character in half. */
describe("clipping a notification's text", () => {
    it("leaves text inside the bound alone", () => {
        expect(clip("nerven 😁", 200)).toBe("nerven 😁");
    });

    it("never leaves half an emoji at the end", () => {
        // "abc" and then a two-unit emoji: four units would split it.
        expect(clip("abc😁", 4)).toBe("abc");
        expect(clip("abc😁", 5)).toBe("abc😁");
    });

    it("keeps a joined emoji whole or not at all", () => {
        const family = "👨‍👩‍👧";
        expect(clip(`hi ${family}`, 5)).toBe("hi ");
        expect(clip(`hi ${family}`, 3 + family.length)).toBe(`hi ${family}`);
    });
});
