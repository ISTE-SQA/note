import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * The signing certificate of an APK, read out of the APK Signing Block.
 *
 *     node scripts/apk-signing-cert.mjs dist/android/note-1.0.14-release.apk [more.apk ...]
 *
 * **Why this exists rather than `keytool`.** Android replaces an installed app only when the new APK
 * carries the same signing key, so comparing the fingerprint against the published one is the last
 * check before an upload — and the one step there is no undoing, since a wrong key means everyone
 * holding the app has to uninstall and lose the offline copy. The release build signs with v2 and
 * leaves v1 jar signatures off, and `keytool -printcert -jarfile` reads *only* v1: it answers
 * `Not a signed jar file` and tells you nothing about the signature that is actually there.
 * `apksigner` would do it, and lives in an Android SDK this machine deliberately does not have
 * (ADR 0101 — the toolchain is in a container).
 *
 * **Check it against an artefact whose answer is already recorded** before trusting a run of it.
 * The first version of this hashed the signatures rather than the certificate — both are
 * length-prefixed blobs a few bytes apart, and the result looks exactly like a fingerprint, except
 * that it differs for every build of one key. What caught it was that the published 1.0.13 did not
 * reproduce the `3fd7b2b1…` on record for it. Printing an unexplained hash is worse than printing
 * nothing, so this prints the version too, and `--expect` makes the comparison the exit code.
 */
const MAGIC = Buffer.from("APK Sig Block 42");
const SCHEMES = new Map([
    [0x7109871a, "v2"],
    [0xf05368c0, "v3"],
    [0x1b93ad61, "v3.1"]
]);

/** The block sits between the archive's entries and its central directory, framed by its own size twice. */
function signingBlock(apk) {
    const at = apk.lastIndexOf(MAGIC);
    if (at === -1) {
        throw new Error("no APK Signing Block: not a v2/v3-signed APK");
    }
    const sizeAtEnd = apk.readBigUInt64LE(at - 8);
    const start = at + MAGIC.length - 8 - Number(sizeAtEnd);
    if (start < 0 || apk.readBigUInt64LE(start) !== sizeAtEnd) {
        throw new Error("the signing block's two sizes disagree");
    }
    return apk.subarray(start + 8, at - 8);
}

/** id-value pairs, each prefixed with its own 64-bit length. */
function* pairs(block) {
    let at = 0;
    while (at + 12 <= block.length) {
        const length = Number(block.readBigUInt64LE(at));
        yield { id: block.readUInt32LE(at + 8), value: block.subarray(at + 12, at + 8 + length) };
        at += 8 + length;
    }
}

/** A run of 32-bit-length-prefixed elements. */
function* elements(buffer) {
    let at = 0;
    while (at + 4 <= buffer.length) {
        const length = buffer.readUInt32LE(at);
        yield buffer.subarray(at + 4, at + 4 + length);
        at += 4 + length;
    }
}

/** Every signer's leaf certificate, as `{ scheme, sha256 }`. */
export function signingCertificates(apk) {
    const found = [];
    for (const { id, value } of pairs(signingBlock(apk))) {
        const scheme = SCHEMES.get(id);
        if (!scheme) continue;
        // The pair's value is itself one length-prefixed sequence *of* signers — a level deeper than
        // the shape in the spec reads like, and the level the first version of this skipped.
        const [signers] = elements(value);
        if (!signers) continue;
        for (const signer of elements(signers)) {
            const [signedData] = elements(signer);
            if (!signedData) continue;
            // signed data := digests | certificates | attributes. The leaf comes first.
            const [, certificates] = elements(signedData);
            if (!certificates) continue;
            for (const certificate of elements(certificates)) {
                found.push({ scheme, sha256: createHash("sha256").update(certificate).digest("hex") });
                break;
            }
        }
    }
    if (found.length === 0) {
        throw new Error("the signing block carries no v2/v3 signer");
    }
    return found;
}

const args = process.argv.slice(2);
const expectAt = args.indexOf("--expect");
const expect = expectAt === -1 ? undefined : args[expectAt + 1]?.toLowerCase();
// `expectAt + 1` is index 0 when the flag is absent, which would eat the first file.
const files = expectAt === -1 ? args : args.filter((_, i) => i !== expectAt && i !== expectAt + 1);

if (files.length === 0) {
    console.error("Usage: node scripts/apk-signing-cert.mjs <apk> [...] [--expect <sha256>]");
    process.exit(1);
}

let failed = false;
for (const file of files) {
    let certificates;
    try {
        certificates = signingCertificates(readFileSync(file));
    } catch (error) {
        // A stack trace here reads as a broken script rather than as the answer, which for a check
        // run before an upload is the wrong impression entirely.
        console.error(`${file}\n  ${error instanceof Error ? error.message : error}`);
        failed = true;
        continue;
    }
    for (const { scheme, sha256 } of certificates) {
        const verdict = expect ? (sha256 === expect ? "  matches" : "  DIFFERS from --expect") : "";
        if (expect && sha256 !== expect) failed = true;
        console.log(`${file}\n  ${scheme}  sha256 ${sha256}${verdict}`);
    }
}
process.exit(failed ? 1 : 0);
