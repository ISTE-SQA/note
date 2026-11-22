import type { PushMessage } from "@note/protocol";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * The sealed form of a push (ADR 0211), which is all Google is ever given.
 *
 * An FCM data message is a map of strings, so the envelope is four of them:
 *
 * - `v` — the format, `"1"`.
 * - `k` — which of the account's keys sealed it. A device holding a different one knows before it
 *   tries, and can say so instead of failing to authenticate.
 * - `n` — the 12-byte GCM nonce, base64.
 * - `c` — the ciphertext with its 16-byte tag appended, base64. That is the layout Java's
 *   `Cipher.getInstance("AES/GCM/NoPadding")` reads and writes, so the phone decrypts it in one call.
 *
 * The additional data is `note-push:v1:<key id>`, binding the ciphertext to the format and the key.
 */

export const envelopeVersion = "1";
const algorithm = "aes-256-gcm";
const tagBytes = 16;

export interface Envelope {
    v: string;
    k: string;
    n: string;
    c: string;
}

function aad(keyId: string): Buffer {
    return Buffer.from(`note-push:v${envelopeVersion}:${keyId}`, "utf8");
}

/** Encrypts a push under the device's key, binding the key id as associated data. */
export function seal(key: { id: string; secret: Buffer }, message: PushMessage): Envelope {
    const nonce = randomBytes(12);
    const cipher = createCipheriv(algorithm, key.secret, nonce, { authTagLength: tagBytes });
    cipher.setAAD(aad(key.id));
    const body = Buffer.concat([cipher.update(JSON.stringify(message), "utf8"), cipher.final(), cipher.getAuthTag()]);
    return { v: envelopeVersion, k: key.id, n: nonce.toString("base64"), c: body.toString("base64") };
}

/** The phone's half, here so the tests can prove the two agree. Undefined when it does not open. */
export function open(key: { id: string; secret: Buffer }, envelope: Envelope): unknown {
    if (envelope.v !== envelopeVersion || envelope.k !== key.id) {
        return undefined;
    }
    const body = Buffer.from(envelope.c, "base64");
    if (body.length <= tagBytes) {
        return undefined;
    }
    const decipher = createDecipheriv(algorithm, key.secret, Buffer.from(envelope.n, "base64"), {
        authTagLength: tagBytes
    });
    decipher.setAAD(aad(key.id));
    decipher.setAuthTag(body.subarray(body.length - tagBytes));
    try {
        const plain = Buffer.concat([decipher.update(body.subarray(0, body.length - tagBytes)), decipher.final()]);
        return JSON.parse(plain.toString("utf8"));
    } catch {
        return undefined;
    }
}

/**
 * FCM refuses a data payload over 4096 bytes. A sealed message is its JSON plus 28 bytes, base64'd,
 * so a body is cut well before that — the notification centre has the whole of it, and a toast shows
 * three lines.
 */
export const bodyLimit = 1200;
