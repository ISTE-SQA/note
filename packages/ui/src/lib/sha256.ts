/**
 * SHA-256 of some bytes, as lowercase hex.
 *
 * A thin wrapper over WebCrypto, kept because the platform's blob protocol makes the browser
 * responsible for the content address of what it uploads, and every caller of that wants hex.
 *
 * It used to carry a sixty-line FIPS 180-4 implementation beside this, for an origin without a
 * certificate — where `crypto.subtle` is `undefined` rather than restricted. That is not a case this
 * app supports: it is served over localhost or HTTPS and nothing else.
 */

/** Lowercase hex SHA-256 of the given bytes. */
export async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const digest = await crypto.subtle.digest("SHA-256", view as unknown as BufferSource);
    return hex(new Uint8Array(digest));
}

function hex(bytes: Uint8Array): string {
    let out = "";
    for (const byte of bytes) {
        out += byte.toString(16).padStart(2, "0");
    }
    return out;
}
