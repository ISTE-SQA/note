import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { Config } from "../config.js";

/**
 * Authenticated encryption for the few things the platform stores that it must later **produce**
 * rather than merely recognise (D3, ADR 0010).
 *
 * Almost every secret in this system is hashed: a session token, a password, a plugin's service token
 * as the platform verifies it. Hashing is right whenever the question is "is this the same value
 * again". It is wrong for a mailbox password, which has to be handed to an IMAP server, and for the
 * copy of a service token the platform presents when it calls a plugin back — those have to come out
 * again, so they are encrypted instead, and this is the one place that knows how.
 */

const algorithm = "aes-256-gcm";
/** GCM's standard nonce length; anything else costs a counter rehash and buys nothing. */
const nonceBytes = 12;
const tagBytes = 16;

export interface Sealed {
    nonce: Uint8Array;
    /** Ciphertext with the authentication tag appended, so a row needs two columns rather than three. */
    ciphertext: Uint8Array;
}

/**
 * The key, derived once.
 *
 * `SECRETS_KEY` when it is set; otherwise HKDF from `AUTH_SECRET` under an info string naming this
 * use, so the derived key is unrelated to anything else that secret produces. The salt is constant and
 * public on purpose — here it is a domain separator, not entropy; the entropy is the input key.
 */
function deriveKey(config: Config): Buffer {
    if (config.SECRETS_KEY) {
        const key = Buffer.from(config.SECRETS_KEY, "base64");
        if (key.length !== 32) {
            throw new Error("SECRETS_KEY must be 32 bytes, base64-encoded");
        }
        return key;
    }
    return Buffer.from(hkdfSync("sha256", Buffer.from(config.AUTH_SECRET, "utf8"), "note.secrets.v1", "secretbox", 32));
}

/** Encrypts and decrypts the secrets the platform must later produce, under the instance's secret key. */
export class SecretBox {
    private readonly key: Buffer;

    constructor(config: Config) {
        this.key = deriveKey(config);
    }

    /**
     * `aad` binds the ciphertext to where it lives — a container id and a property name, a plugin id.
     * A value lifted out of one row and pasted into another then fails to decrypt, instead of quietly
     * becoming that row's credential.
     */
    seal(aad: string, plaintext: string): Sealed {
        const nonce = randomBytes(nonceBytes);
        const cipher = createCipheriv(algorithm, this.key, nonce, { authTagLength: tagBytes });
        cipher.setAAD(Buffer.from(aad, "utf8"));
        const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
        return { nonce, ciphertext };
    }

    /**
     * Returns undefined rather than throwing when the payload does not authenticate — which in
     * practice means the key changed under it, `AUTH_SECRET` having been rotated with `SECRETS_KEY`
     * unset. The caller's honest response is "this credential is gone, reconfigure it", and that reads
     * better as an absent value than as an exception from a decrypt call three layers down.
     */
    open(aad: string, sealed: Sealed): string | undefined {
        const payload = Buffer.from(sealed.ciphertext);
        if (payload.length <= tagBytes) {
            return undefined;
        }
        const decipher = createDecipheriv(algorithm, this.key, Buffer.from(sealed.nonce), { authTagLength: tagBytes });
        decipher.setAAD(Buffer.from(aad, "utf8"));
        decipher.setAuthTag(payload.subarray(payload.length - tagBytes));
        try {
            return Buffer.concat([
                decipher.update(payload.subarray(0, payload.length - tagBytes)),
                decipher.final()
            ]).toString("utf8");
        } catch {
            return undefined;
        }
    }
}
