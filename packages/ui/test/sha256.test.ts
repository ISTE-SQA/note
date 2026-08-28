import { createHash, webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";

import { sha256Bytes } from "../src/lib/sha256.js";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

describe("sha256Bytes", () => {
    it("matches the published vectors", () => {
        expect(hex(sha256Bytes(new Uint8Array()))).toBe(
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        expect(hex(sha256Bytes(new TextEncoder().encode("abc")))).toBe(
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    });

    /**
     * The lengths either side of a block boundary are where a padding mistake lives: 55 is the last
     * that fits its length word in the same block, 56 is the first that needs another one, and 64
     * is a whole block of message followed by a whole block of padding.
     */
    it("agrees with node's implementation across the block boundaries", () => {
        for (const length of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000]) {
            const input = new Uint8Array(length);
            webcrypto.getRandomValues(input);
            expect(hex(sha256Bytes(input)), `length ${length}`).toBe(createHash("sha256").update(input).digest("hex"));
        }
    });

    it("agrees with WebCrypto, which is what a secure context would have used", async () => {
        for (let i = 0; i < 32; i++) {
            const input = new Uint8Array(Math.floor(Math.random() * 300));
            webcrypto.getRandomValues(input);
            const native = new Uint8Array(await webcrypto.subtle.digest("SHA-256", input));
            expect(hex(sha256Bytes(input))).toBe(hex(native));
        }
    });
});
