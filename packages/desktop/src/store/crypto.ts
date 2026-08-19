import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { SecretBox } from "../session.js";

/**
 * The local copy's encryption (ADR 0041).
 *
 * D3 says the server can read your data. It does not say a stolen laptop can, and the desktop app is
 * the first thing in this product that puts a readable copy of an instance on a machine somebody can
 * walk off with. So everything that is user content — a CRDT payload, a file's bytes, a container's
 * title, a cached response — is sealed before it reaches the disk.
 *
 * ### Where the key lives
 *
 * A random 32-byte key, generated once, kept in the session file **encrypted by the operating
 * system** through Electron's `safeStorage` — DPAPI on Windows, the Keychain on macOS, libsecret on
 * Linux. That is one indirection rather than encrypting every value with `safeStorage` directly, for
 * two reasons: `safeStorage` is a synchronous call into the OS and is far too slow to run per row,
 * and a key of our own can be rotated without asking the OS to re-encrypt anything.
 *
 * If the OS offers no keyring at all, there is no key and there is no local copy — the app runs
 * online-only and says so. Falling back to an unencrypted store would be a silent downgrade of the
 * one thing the user asked for when they chose to keep a copy.
 *
 * ### What is sealed and what is not
 *
 * Sealed: bodies, payloads, titles, text. In the clear: ids, parent ids, sort keys, sizes, digests
 * and timestamps — the things a query has to compare. Someone with the file learns that a container
 * exists, how big it is and where it sits; they do not learn what it says or what it is called. That
 * boundary is the price of the store being a database rather than an opaque blob, and it is drawn
 * where it is so that eviction, quotas and the tree can be answered without a key.
 */

const algorithm = "aes-256-gcm";
const nonceBytes = 12;
const tagBytes = 16;

export class Sealer {
    constructor(private readonly key: Buffer) {}

    /** `nonce | ciphertext | tag`, which is self-contained: nothing else has to be stored beside it. */
    seal(plain: Buffer | string): Buffer {
        const nonce = randomBytes(nonceBytes);
        const cipher = createCipheriv(algorithm, this.key, nonce);
        const body = Buffer.concat([cipher.update(Buffer.from(plain)), cipher.final()]);
        return Buffer.concat([nonce, body, cipher.getAuthTag()]);
    }

    /**
     * Undoes {@link seal}, or throws.
     *
     * Throwing is right and the caller treats it as a miss: a value that does not authenticate was
     * written by a different key or has been tampered with, and either way the honest answer is that
     * this machine does not have that data any more.
     */
    open(sealed: Buffer): Buffer {
        if (sealed.length < nonceBytes + tagBytes) {
            throw new Error("Sealed value is too short to be one");
        }
        const nonce = sealed.subarray(0, nonceBytes);
        const tag = sealed.subarray(sealed.length - tagBytes);
        const body = sealed.subarray(nonceBytes, sealed.length - tagBytes);
        const decipher = createDecipheriv(algorithm, this.key, nonce);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(body), decipher.final()]);
    }

    openText(sealed: Buffer): string {
        return this.open(sealed).toString("utf8");
    }
}

/**
 * The store's key, made on first use and kept in the session file under the operating system's own
 * encryption. Returns nothing when there is no keyring to hold it — see the note above about why that
 * is a refusal rather than a fallback.
 */
export function loadKey(
    box: SecretBox,
    stored: string | undefined,
    remember: (value: string) => void
): Sealer | undefined {
    if (!box.isEncryptionAvailable()) {
        return undefined;
    }
    if (stored) {
        try {
            return new Sealer(Buffer.from(box.decryptString(Buffer.from(stored, "base64")), "base64"));
        } catch {
            // A key this installation can no longer decrypt is a key the store's contents are lost
            // to. A new one is made below; the store is dropped by whoever notices its values do not
            // open, which is the same path as a corrupted file.
        }
    }
    const key = randomBytes(32);
    remember(box.encryptString(key.toString("base64")).toString("base64"));
    return new Sealer(key);
}
