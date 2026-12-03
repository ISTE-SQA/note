import { createCipheriv, createDecipheriv, createSecretKey, KeyObject, randomBytes } from "node:crypto";
import type { SecretBox } from "../session.js";

/**
 * The local copy's encryption (ADR 0041).
 *
 * The server can read your data, by design. That does not mean a stolen laptop can, and the desktop app is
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

/**
 * How many nonces are drawn from the operating system at a time.
 *
 * `randomBytes(12)` is a syscall's worth of ceremony for twelve bytes, and a first copy asks for tens
 * of thousands of them: a V8 CPU profile of one put `randomFillSync` at 3.8% of the process's own
 * time, above the encryption it is for. Drawing a page of them and handing out slices is the same
 * bytes from the same generator, which is what makes this a buffering change rather than a
 * cryptographic one — the pool is never reused, never persisted, and refilled before it runs out.
 */
const noncePool = 4096 - (4096 % nonceBytes);

/** Seals and opens what the copy writes, with the store's key (AES-GCM). */
export class Sealer {
    /**
     * The key as a `KeyObject`, made once.
     *
     * `createCipheriv` accepts the raw bytes and turns them into one of these on **every call** — and
     * a first copy makes tens of thousands of calls. Measured with a V8 CPU profile of a copy of
     * 10,111 containers: `getKeyObjectSlots` and `createCipherBase` together were about 15% of the
     * process's own time, which is the key being re-derived 60,000 times rather than the encryption.
     * The bytes are the same object either way; this only says so once.
     */
    private readonly secret: KeyObject;

    /** Random bytes drawn ahead, and how far into them {@link Sealer.nonce} has got. */
    private pool = randomBytes(noncePool);
    private drawn = 0;

    /**
     * From the key's bytes, or from the `KeyObject` another sealer holds — which is how the local
     * database's thread gets the key (`database.ts`): a `KeyObject` crosses to a worker as itself,
     * and the bytes never have to be put anywhere a message can see them.
     */
    constructor(key: Buffer | KeyObject) {
        this.secret = key instanceof KeyObject ? key : createSecretKey(key);
    }

    /** The key, to hand to a thread that seals with it. See the constructor. */
    shareable(): KeyObject {
        return this.secret;
    }

    /**
     * A nonce that has never been used with this key. See {@link noncePool}.
     *
     * `subarray` rather than a copy: the slice is handed to `createCipheriv`, which reads it, and it
     * is then written into the sealed value — after which nothing holds a reference to it. A fresh
     * pool is drawn the moment the current one cannot serve a whole nonce, so no nonce ever spans two
     * pools and none is ever handed out twice.
     */
    private nonce(): Buffer {
        if (this.drawn + nonceBytes > this.pool.length) {
            this.pool = randomBytes(noncePool);
            this.drawn = 0;
        }
        const nonce = this.pool.subarray(this.drawn, this.drawn + nonceBytes);
        this.drawn += nonceBytes;
        return nonce;
    }

    /**
     * `nonce | ciphertext | tag`, **bound to something that is not the value itself**.
     *
     * The local database's filesystem (`sealed-fs.ts`) is the caller. It seals a file a block at a
     * time and has to be able to read block nine without reading blocks one to eight, so a block
     * carries its own nonce — and nothing in the block says *which* block it is. Without that said
     * somewhere, a copy of block nine written over block three authenticates perfectly: the bytes
     * were sealed by this key, they are simply in the wrong place, and what comes back is a valid
     * page of the wrong data. The extra data is the file's id and the block's index, so a block that
     * has been moved fails to open instead.
     *
     * Not verified against the disk by anything here — `cipher.final()` does it, because GCM's tag
     * covers the additional data as well as the ciphertext.
     */
    sealWith(plain: Buffer, extra: Buffer): Buffer {
        const nonce = this.nonce();
        const cipher = createCipheriv(algorithm, this.secret, nonce);
        cipher.setAAD(extra);
        const body = Buffer.concat([cipher.update(plain), cipher.final()]);
        return Buffer.concat([nonce, body, cipher.getAuthTag()]);
    }

    /** Undoes {@link sealWith}, or throws — including when `extra` is not what it was sealed with. */
    openWith(sealed: Buffer, extra: Buffer): Buffer {
        if (sealed.length < nonceBytes + tagBytes) {
            throw new Error("Sealed value is too short to be one");
        }
        const decipher = createDecipheriv(algorithm, this.secret, sealed.subarray(0, nonceBytes));
        decipher.setAAD(extra);
        decipher.setAuthTag(sealed.subarray(sealed.length - tagBytes));
        return Buffer.concat([
            decipher.update(sealed.subarray(nonceBytes, sealed.length - tagBytes)),
            decipher.final()
        ]);
    }

    /** `nonce | ciphertext | tag`, which is self-contained: nothing else has to be stored beside it. */
    seal(plain: Buffer | string): Buffer {
        const nonce = this.nonce();
        const cipher = createCipheriv(algorithm, this.secret, nonce);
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
        const decipher = createDecipheriv(algorithm, this.secret, nonce);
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
