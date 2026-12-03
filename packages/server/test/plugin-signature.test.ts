import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkSuccession, fingerprintOfPem, sha256, verifySignature } from "../src/plugins/signature.js";
// The build's half, so the two halves are proved to agree on the format rather than assumed to.
import { signBundle } from "../../../scripts/lib/plugin-signing.mjs";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The rules a plugin's signature is held to (ADR 0233), without a database or a network. */

const manifestBytes = new TextEncoder().encode(JSON.stringify({ id: "dev.note.x", name: "X" }));

function signed(key: KeyObject, statement: object) {
    const text = JSON.stringify(statement);
    return {
        statement: text,
        publicKey: key.export({ type: "spki", format: "der" }).toString("base64"),
        signature: ""
    };
}

function keyPair() {
    return generateKeyPairSync("ed25519");
}

function signatureFor(pair: ReturnType<typeof keyPair>, overrides: Record<string, unknown> = {}) {
    const statement = {
        format: "note-plugin-signature/1",
        id: "dev.note.x",
        manifest: sha256(manifestBytes),
        files: { "/assets/a-AbCdEf12.js": sha256("a") },
        signedAt: "2026-12-03T12:00:00.000Z",
        ...overrides
    };
    const file = signed(pair.publicKey, statement);
    file.signature = sign(null, Buffer.from(file.statement), pair.privateKey).toString("base64");
    return file;
}

describe("a plugin signature", () => {
    it("verifies, and says which key and which files", () => {
        const pair = keyPair();
        const verified = verifySignature(signatureFor(pair), manifestBytes, "dev.note.x");
        expect(verified.fingerprint).toBe(
            fingerprintOfPem(pair.publicKey.export({ type: "spki", format: "pem" }) as string)
        );
        expect(verified.files).toEqual({ "/assets/a-AbCdEf12.js": sha256("a") });
    });

    it("refuses a changed statement, another manifest, another plugin, and another key", () => {
        const pair = keyPair();
        const good = signatureFor(pair);
        const tampered = { ...good, statement: good.statement.replace("12:00", "13:00") };
        expect(() => verifySignature(tampered, manifestBytes, "dev.note.x")).toThrow(/does not verify/);
        expect(() => verifySignature(good, new TextEncoder().encode("{}"), "dev.note.x")).toThrow(
            /another plugin.json/
        );
        expect(() => verifySignature(good, manifestBytes, "dev.note.y")).toThrow(/signs something else/);
        const other = {
            ...good,
            publicKey: keyPair().publicKey.export({ type: "spki", format: "der" }).toString("base64")
        };
        expect(() => verifySignature(other, manifestBytes, "dev.note.x")).toThrow(/does not verify/);
    });

    it("agrees with the build that signs it", async () => {
        const dir = await mkdtemp(join(tmpdir(), "note-sign-"));
        await mkdir(join(dir, "assets"));
        await writeFile(join(dir, "assets", "index-BQIjMPTe.js"), "export {};\n");
        const manifest = { id: "dev.note.x", frontend: { entry: "/assets/index-BQIjMPTe.js", css: [], files: [] } };
        await writeFile(join(dir, "plugin.json"), JSON.stringify(manifest));
        await signBundle(dir, keyPair().privateKey);

        const raw = JSON.parse(await readFile(join(dir, "plugin.sig.json"), "utf8"));
        const verified = verifySignature(raw, await readFile(join(dir, "plugin.json")), "dev.note.x");
        expect(verified.files).toEqual({ "/assets/index-BQIjMPTe.js": sha256("export {};\n") });
    });
});

describe("who may follow whom", () => {
    const pair = keyPair();
    const held = verifySignature(signatureFor(pair), manifestBytes, "dev.note.x");
    const later = verifySignature(
        signatureFor(pair, { signedAt: "2026-12-04T00:00:00.000Z" }),
        manifestBytes,
        "dev.note.x"
    );
    const earlier = verifySignature(
        signatureFor(pair, { signedAt: "2026-12-01T00:00:00.000Z" }),
        manifestBytes,
        "dev.note.x"
    );
    const stranger = verifySignature(signatureFor(keyPair()), manifestBytes, "dev.note.x");
    const update = { held, installed: true, reinstall: false };

    it("lets an update signed later by the same key through", () => {
        expect(() => checkSuccession("dev.note.x", later, update)).not.toThrow();
    });

    it("refuses another key, an older build, and no signature at all, on an update", () => {
        expect(() => checkSuccession("dev.note.x", stranger, update)).toThrow(/another key/);
        expect(() => checkSuccession("dev.note.x", earlier, update)).toThrow(/signed before/);
        expect(() => checkSuccession("dev.note.x", undefined, update)).toThrow(/not signed/);
    });

    it("lets an administrator re-install with another key, unless the installer named one", () => {
        expect(() => checkSuccession("dev.note.x", stranger, { ...update, reinstall: true })).not.toThrow();
        expect(() =>
            checkSuccession("dev.note.x", stranger, { ...update, reinstall: true, expect: held.fingerprint })
        ).toThrow(/not signed by the key/);
    });

    it("lets an unsigned installation take any build, signed or not", () => {
        const unsigned = { held: undefined, installed: true, reinstall: false };
        expect(() => checkSuccession("dev.note.x", undefined, unsigned)).not.toThrow();
        expect(() => checkSuccession("dev.note.x", stranger, unsigned)).not.toThrow();
    });
});
