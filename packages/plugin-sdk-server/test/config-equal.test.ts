import { sameConfig } from "../src/config-equal.js";
import { describe, expect, it } from "vitest";

describe("sameConfig", () => {
    it("ignores the key order Postgres gave back", () => {
        // Exactly the pair that kept an idle RocketChat mirror writing: `serverSettings()` builds
        // `uploads` as `{ allow, deny }`, and the same object read back out of `jsonb` is
        // `{ deny, allow }`, because jsonb stores keys sorted by length and then by bytes.
        const built = { allow: [], deny: ["image/svg+xml"] };
        const stored = JSON.parse('{"deny":["image/svg+xml"],"allow":[]}') as unknown;
        expect(JSON.stringify(built) === JSON.stringify(stored)).toBe(false);
        expect(sameConfig(built, stored)).toBe(true);
    });

    it("ignores key order at every depth", () => {
        const left = { a: 1, nested: { x: [{ p: 1, q: 2 }], y: 3 } };
        const right = { nested: { y: 3, x: [{ q: 2, p: 1 }] }, a: 1 };
        expect(sameConfig(left, right)).toBe(true);
    });

    it("still sees a changed value", () => {
        expect(sameConfig({ status: "online" }, { status: "offline" })).toBe(false);
        expect(sameConfig({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    });

    it("keeps array order, which is content rather than layout", () => {
        expect(sameConfig({ deny: ["a", "b"] }, { deny: ["b", "a"] })).toBe(false);
    });

    it("treats a key holding undefined as absent, because neither side can store one", () => {
        expect(sameConfig({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    });

    it("compares scalars and null the way the guards expect", () => {
        expect(sameConfig(null, null)).toBe(true);
        expect(sameConfig(null, {})).toBe(false);
        expect(sameConfig(1, 1)).toBe(true);
    });
});
