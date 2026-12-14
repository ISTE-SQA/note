import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Signing a plugin bundle at build time (ADR 0233).
 *
 * The build writes `plugin.sig.json` beside `plugin.json`: a statement naming the plugin, the SHA-256
 * of the exact `plugin.json` bytes and of every file the manifest lists, and when it was signed; the
 * publisher's Ed25519 public key; and the signature over the statement. The statement is kept as the
 * exact string that was signed, so the platform verifies those bytes and never has to re-serialise
 * anything the same way twice.
 *
 * Which key:
 * - `NOTE_PLUGIN_SIGNING_KEY_FILE` names a PEM private key. The image build sets it to a BuildKit
 *   secret; when the secret was not passed the file is absent, and the bundle is built **unsigned**,
 *   loudly. A release whose plugins are pinned to Note's key then fails at `plugins:sync`.
 * - Unset, which is development: a key generated on first use at
 *   `$XDG_CONFIG_HOME/note/plugin-signing-dev.pem` (outside the repository), so a checkout signs
 *   exactly as a release does, with a key nobody else trusts.
 *
 * `NOTE_PLUGIN_SIGNING=deferred` makes the build sign nothing and say nothing: the image build does
 * that, so that the key is never in the same step as the build's dependencies, and signs afterwards
 * by running this file over the finished bundles, in a step with no network that has the key and
 * runs nothing else (`node scripts/lib/plugin-signing.mjs [--require] <dist>…`, see the end).
 */

const signatureFormat = "note-plugin-signature/1";

/** The development key's path. */
function devKeyPath() {
    const config = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
    return join(config, "note", "plugin-signing-dev.pem");
}

/** The development key, made the first time it is asked for. Readable by its owner only. */
function devKey() {
    const path = devKeyPath();
    if (!existsSync(path)) {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        const { privateKey } = generateKeyPairSync("ed25519");
        writeFileSync(path, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
    }
    return createPrivateKey(readFileSync(path));
}

/**
 * The key this build signs with, or undefined when it builds unsigned. Answers why, for the log.
 *
 * @returns {{ key: import("node:crypto").KeyObject | undefined, source: string }}
 */
function signingKey() {
    const file = process.env.NOTE_PLUGIN_SIGNING_KEY_FILE;
    if (file === undefined) {
        return { key: devKey(), source: `the development key at ${devKeyPath()}` };
    }
    if (!existsSync(file) || readFileSync(file).length === 0) {
        return { key: undefined, source: `no key at ${file}` };
    }
    return { key: createPrivateKey(readFileSync(file)), source: file };
}

/** SHA-256 of some bytes, hex. */
function sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Signs the bundle in `dir` whose manifest has just been written, with `key`. Writes
 * `plugin.sig.json` and answers the statement it signed.
 *
 * @param {string} dir the plugin's `dist/`
 * @param {import("node:crypto").KeyObject} key an Ed25519 private key
 * @param {Date} [now]
 */
export async function signBundle(dir, key, now = new Date()) {
    const manifestBytes = await readFile(join(dir, "plugin.json"));
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    const frontend = manifest.frontend ?? {};
    const paths = [...new Set([frontend.entry, ...(frontend.css ?? []), ...(frontend.files ?? [])])]
        .filter(Boolean)
        .sort();
    const files = {};
    for (const path of paths) {
        files[path] = sha256(await readFile(join(dir, path.slice(1))));
    }
    const statement = JSON.stringify({
        format: signatureFormat,
        id: manifest.id,
        manifest: sha256(manifestBytes),
        files,
        signedAt: now.toISOString()
    });
    const publicKey = createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64");
    const signature = sign(null, Buffer.from(statement, "utf8"), key).toString("base64");
    await writeFile(join(dir, "plugin.sig.json"), `${JSON.stringify({ statement, publicKey, signature }, null, 2)}\n`);
    return statement;
}

/**
 * Signs the bundle in `dir` with whatever key {@link signingKey} finds, or — when it finds none —
 * removes any signature left over and says loudly that this plugin was built unsigned.
 *
 * @param {string} dir the plugin's `dist/`
 * @param {string} id the plugin's id, for the warning
 */
export async function signOrWarn(dir, id) {
    if (process.env.NOTE_PLUGIN_SIGNING === "deferred") {
        await rm(join(dir, "plugin.sig.json"), { force: true });
        return;
    }
    const { key, source } = signingKey();
    if (key) {
        await signBundle(dir, key);
        return;
    }
    await rm(join(dir, "plugin.sig.json"), { force: true });
    process.stderr.write(
        `\n[${id}] BUILT UNSIGNED: ${source}. An instance that pins this plugin's key will refuse it.\n\n`
    );
}

/**
 * The signing step on its own: signs every bundle named, each a plugin's finished `dist/`, with the
 * key {@link signingKey} finds, or warns per bundle as the build would. With `--require`, finding no
 * key is an error and nothing is signed. Exits non-zero on any failure.
 *
 * @param {string[]} args the command line after the script
 */
async function signDists(args) {
    const required = args.includes("--require");
    const dirs = args.filter((arg) => arg !== "--require");
    if (dirs.length === 0) {
        throw new Error("usage: node scripts/lib/plugin-signing.mjs [--require] <plugin dist>…");
    }
    const { key, source } = signingKey();
    if (required && !key) {
        throw new Error(`--require, and ${source}: refusing to leave the bundles unsigned`);
    }
    for (const dir of dirs) {
        const { id } = JSON.parse(await readFile(join(dir, "plugin.json"), "utf8"));
        await signOrWarn(dir, id);
        process.stdout.write(`${key ? "signed" : "UNSIGNED"} ${id} (${dir})\n`);
    }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    delete process.env.NOTE_PLUGIN_SIGNING;
    signDists(process.argv.slice(2)).catch((error) => {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
    });
}
