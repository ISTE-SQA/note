/**
 * SHA-256, in every browsing context.
 *
 * `crypto.subtle` is **secure-context only** — on an origin without a certificate it is `undefined`,
 * not merely restricted. The platform's blob protocol makes the browser responsible for the content
 * address of what it uploads, so without this every upload fails with a `TypeError` on a property of
 * `undefined`.
 *
 * The fallback below is FIPS 180-4 §6.2, about sixty lines and no dependency. It is used only when
 * `crypto.subtle` is missing; where WebCrypto exists it does the work, because it is native, and
 * because two implementations that disagree on one file would be a content address that does not
 * address the same content twice.
 */

/** Lowercase hex SHA-256 of the given bytes. */
export async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (typeof crypto !== "undefined" && crypto.subtle !== undefined) {
        const digest = await crypto.subtle.digest("SHA-256", view as unknown as BufferSource);
        return hex(new Uint8Array(digest));
    }
    return hex(sha256Bytes(view));
}

function hex(bytes: Uint8Array): string {
    let out = "";
    for (const byte of bytes) {
        out += byte.toString(16).padStart(2, "0");
    }
    return out;
}

// The first 32 bits of the fractional parts of the cube roots of the first 64 primes.
// prettier-ignore
const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

function rotr(value: number, bits: number): number {
    return (value >>> bits) | (value << (32 - bits));
}

/**
 * The digest itself, without the WebCrypto preference. Exported so that the test can hold it
 * against `crypto.subtle` directly rather than against whichever of the two the environment happens
 * to select — a fallback nothing compares to the real thing is a fallback nobody has checked.
 */
export function sha256Bytes(input: Uint8Array): Uint8Array {
    // The first 32 bits of the fractional parts of the square roots of the first 8 primes.
    const h = new Uint32Array([
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
    ]);

    // A 1 bit, then zeroes, then the length in bits as a 64-bit big-endian integer.
    const blocks = (((input.length + 8) >> 6) + 1) * 64;
    const padded = new Uint8Array(blocks);
    padded.set(input);
    padded[input.length] = 0x80;

    // The length fits in 53 bits long before it fills a browser's memory, so the high word is
    // computed by division rather than with BigInt.
    const bits = input.length * 8;
    const view = new DataView(padded.buffer);
    view.setUint32(blocks - 8, Math.floor(bits / 0x100000000), false);
    view.setUint32(blocks - 4, bits >>> 0, false);

    const w = new Uint32Array(64);
    for (let offset = 0; offset < blocks; offset += 64) {
        for (let i = 0; i < 16; i++) {
            w[i] = view.getUint32(offset + i * 4, false);
        }
        for (let i = 16; i < 64; i++) {
            const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
            const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }

        let [a, b, c, d, e, f, g, hh] = h;
        for (let i = 0; i < 64; i++) {
            const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const t1 = (hh + s1 + ch + K[i] + w[i]) >>> 0;
            const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (s0 + maj) >>> 0;

            hh = g;
            g = f;
            f = e;
            e = (d + t1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (t1 + t2) >>> 0;
        }

        h[0] = (h[0] + a) >>> 0;
        h[1] = (h[1] + b) >>> 0;
        h[2] = (h[2] + c) >>> 0;
        h[3] = (h[3] + d) >>> 0;
        h[4] = (h[4] + e) >>> 0;
        h[5] = (h[5] + f) >>> 0;
        h[6] = (h[6] + g) >>> 0;
        h[7] = (h[7] + hh) >>> 0;
    }

    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) {
        outView.setUint32(i * 4, h[i], false);
    }
    return out;
}
