import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { sha256Hex } from "../src/lib/sha256.js";

/**
 * What is left to test once the hand-written digest is gone: that the wrapper hands WebCrypto the
 * right bytes and formats what comes back the way a content address is written.
 *
 * The digest itself is the platform's now, so the vectors are here to catch a wrapper that hashes a
 * view's whole buffer instead of the view, which is the one way this can be wrong and still return
 * sixty-four hex characters.
 */
describe("sha256Hex", () => {
    it("matches the published vectors", async () => {
        await expect(sha256Hex(new Uint8Array())).resolves.toBe(
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        await expect(sha256Hex(new TextEncoder().encode("abc"))).resolves.toBe(
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    });

    it("hashes the view it was given, not the buffer behind it", async () => {
        const buffer = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
        const middle = buffer.subarray(2, 5);

        await expect(sha256Hex(middle)).resolves.toBe(
            createHash("sha256")
                .update(Buffer.from([3, 4, 5]))
                .digest("hex")
        );
    });

    it("takes an ArrayBuffer as well as a view", async () => {
        const bytes = new TextEncoder().encode("a paper");

        await expect(sha256Hex(bytes.buffer as ArrayBuffer)).resolves.toBe(
            createHash("sha256").update(Buffer.from(bytes)).digest("hex")
        );
    });
});
