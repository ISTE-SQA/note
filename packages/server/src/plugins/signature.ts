import { createHash, createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { badRequest, conflict } from "../http/errors.js";

/**
 * A plugin's signature, and the rules it is held to (ADR 0233).
 *
 * A publisher signs a bundle at build time (`scripts/lib/plugin-signing.mjs`): a statement naming the
 * plugin, the SHA-256 of the exact `plugin.json` bytes and of every file the manifest lists, and when
 * it was signed. The private key never reaches the cluster, so the process that serves a bundle — a
 * plugin's own backend, the most exposed thing in a deployment — cannot change what the platform will
 * accept.
 *
 * One rule for every plugin, whoever wrote it: **installing pins the key**. The installer may name the
 * key it expects (`plugins:sync` names Note's); otherwise the key the plugin presents is pinned and its
 * fingerprint shown. From then on an update must be signed by the pinned key and must not be older than
 * the signature already held, and a signed installation never becomes unsigned. An unsigned plugin
 * installs and updates unchecked, and the admin page says so. Changing the key is an administrator
 * installing the plugin again.
 */

const signatureFormat = "note-plugin-signature/1";

/** `plugin.sig.json` as served: the exact signed statement, the publisher's key, the signature. */
const signatureFileSchema = z.object({
    statement: z.string().min(1).max(1_000_000),
    /** Base64 DER (SPKI) of an Ed25519 public key. */
    publicKey: z.string().min(1).max(200),
    signature: z.string().min(1).max(200)
});

export type SignatureFile = z.infer<typeof signatureFileSchema>;

const statementSchema = z.object({
    format: z.literal(signatureFormat),
    id: z.string(),
    /** SHA-256 hex of the exact `plugin.json` bytes. */
    manifest: z.string().regex(/^[0-9a-f]{64}$/),
    /** Every file of the bundle, path to SHA-256 hex. */
    files: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)),
    signedAt: z.iso.datetime()
});

/** A signature whose maths and binding to a manifest have been checked. */
export interface VerifiedSignature {
    file: SignatureFile;
    /** SHA-256 hex of the public key's DER: what an administrator compares. */
    fingerprint: string;
    files: Record<string, string>;
    signedAt: string;
}

/** SHA-256 hex. */
export function sha256(bytes: Uint8Array | string): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/** The fingerprint of a public key given as base64 DER (SPKI). */
function fingerprintOf(publicKey: string): string {
    return sha256(Buffer.from(publicKey, "base64"));
}

/**
 * The fingerprint of a PEM public key, for an installer naming the key it expects (`PLUGIN_PUBLISHER_KEY`).
 * Throws on anything that is not an Ed25519 public key.
 */
export function fingerprintOfPem(pem: string): string {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== "ed25519") {
        throw new Error("a plugin publisher key must be an Ed25519 public key");
    }
    return fingerprintOf(key.export({ type: "spki", format: "der" }).toString("base64"));
}

/**
 * Checks a signature file against the manifest bytes it claims to cover. Throws a 400 naming what is
 * wrong: a signature that is present and does not verify is never treated as no signature.
 */
export function verifySignature(raw: unknown, manifestBytes: Uint8Array, pluginId: string): VerifiedSignature {
    const parsed = signatureFileSchema.safeParse(raw);
    if (!parsed.success) {
        throw badRequest(`${pluginId}: plugin.sig.json is not a plugin signature`);
    }
    const file = parsed.data;
    let key;
    try {
        key = createPublicKey({ key: Buffer.from(file.publicKey, "base64"), format: "der", type: "spki" });
    } catch {
        throw badRequest(`${pluginId}: plugin.sig.json names no usable public key`);
    }
    if (
        key.asymmetricKeyType !== "ed25519" ||
        !verify(null, Buffer.from(file.statement, "utf8"), key, Buffer.from(file.signature, "base64"))
    ) {
        throw badRequest(`${pluginId}: plugin.sig.json does not verify`);
    }
    const statement = statementSchema.safeParse(JSON.parse(file.statement));
    if (!statement.success || statement.data.id !== pluginId) {
        throw badRequest(`${pluginId}: plugin.sig.json signs something else`);
    }
    if (statement.data.manifest !== sha256(manifestBytes)) {
        throw badRequest(`${pluginId}: plugin.sig.json was made for another plugin.json`);
    }
    return {
        file,
        fingerprint: fingerprintOf(file.publicKey),
        files: statement.data.files,
        signedAt: statement.data.signedAt
    };
}

/** What a stored signature says, re-read from the row without re-checking the maths it passed once. */
export function storedSignature(file: SignatureFile | null): VerifiedSignature | undefined {
    if (!file) {
        return undefined;
    }
    const statement = statementSchema.parse(JSON.parse(file.statement));
    return { file, fingerprint: fingerprintOf(file.publicKey), files: statement.files, signedAt: statement.signedAt };
}

/** Who is adopting a build, which decides whether the pinned key may change. */
export interface Succession {
    /** The signature the installation holds now, if it is installed. */
    held: VerifiedSignature | undefined;
    /** Whether the installation exists, signed or not. */
    installed: boolean;
    /** The fingerprint the installer requires, if it named one. */
    expect?: string;
    /** An administrator (or `plugins:sync`) installing: may change the pinned key and go back in time. */
    reinstall: boolean;
}

/**
 * Throws a 409 when `next` may not replace what the installation holds: a different key on an update,
 * an older signature on an update, a signed installation going unsigned, or not the key the installer
 * named. See the file comment for the rule; this is it, in one place.
 */
export function checkSuccession(pluginId: string, next: VerifiedSignature | undefined, rules: Succession): void {
    if (rules.expect && next?.fingerprint !== rules.expect) {
        throw conflict(`${pluginId} is not signed by the key this installation requires`);
    }
    if (!rules.held || rules.reinstall) {
        return;
    }
    if (!next) {
        throw conflict(`${pluginId} was installed signed, and this build is not signed`);
    }
    if (next.fingerprint !== rules.held.fingerprint) {
        throw conflict(`${pluginId} is signed by another key; installing it again is how a key changes`);
    }
    if (Date.parse(next.signedAt) < Date.parse(rules.held.signedAt)) {
        throw conflict(`${pluginId}: this build was signed before the one installed`);
    }
}
