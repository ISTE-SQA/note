/**
 * A random identifier, in every browsing context.
 *
 * `crypto.randomUUID` is **secure-context only**, and so is missing on any origin that is not HTTPS
 * or `localhost`. Development never meets that — Vite serves `http://localhost` — and a deployment
 * without a certificate does, at which point a call in a class-field initialiser throws before the
 * application mounts and the page is simply blank. `crypto.getRandomValues` carries no such gate, so
 * the fallback is exact rather than approximate: the same 122 random bits, the same version and
 * variant nibbles, and the same string.
 *
 * `Math.random` is deliberately not the fallback. These identify sync clients and view groups, and a
 * short-cycle PRNG collides between two tabs opened in the same millisecond.
 */

const HEX: readonly string[] = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));

export function randomUUID(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
    }

    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);

    // Version 4, and the RFC 4122 variant.
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    const hex = HEX;
    return (
        hex[bytes[0]] +
        hex[bytes[1]] +
        hex[bytes[2]] +
        hex[bytes[3]] +
        "-" +
        hex[bytes[4]] +
        hex[bytes[5]] +
        "-" +
        hex[bytes[6]] +
        hex[bytes[7]] +
        "-" +
        hex[bytes[8]] +
        hex[bytes[9]] +
        "-" +
        hex[bytes[10]] +
        hex[bytes[11]] +
        hex[bytes[12]] +
        hex[bytes[13]] +
        hex[bytes[14]] +
        hex[bytes[15]]
    );
}
