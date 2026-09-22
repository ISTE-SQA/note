#!/usr/bin/env node
/* eslint-disable no-console -- a build script says what it did on the console, like scripts/*.mjs */
/**
 * Puts everything the APK carries beside the Gradle project (ADR 0211). Run after `npm run build`;
 * `npm run android:build` does both and then Gradle.
 *
 * Three things, all of them generated and none of them committed:
 *
 * 1. **A Node**, per ABI, into `app/src/main/jniLibs/<abi>/`. Termux's build — the one maintained
 *    Node for Android that is recent enough to have `node:sqlite` — fetched by the pins in
 *    `node-runtime.json` and checked against their hashes. Android only extracts files named
 *    `lib*.so` from an APK, and only a file it extracted may be executed (W^X since Android 10), so
 *    the executable becomes `libnode.so` and every library it needs is renamed `libnote_*.so`, with
 *    the names inside the ELF files rewritten to match. The rename is also what keeps our zlib from
 *    being confused with the system's.
 * 2. **The VPN helper**, the Linux build of `note-tunnel`, as `libnotetunnel.so` for the same reason.
 * 3. **The payload**, `app/src/main/assets/payload.zip`: the desktop package's compiled `dist`, the
 *    runtime packages it imports, and the shell as `packages/client/dist` built it. The app unpacks it
 *    once per version, keyed by `payload.sha`.
 *
 * Needs `patchelf` (a pip wheel, `pip install --user patchelf`, is enough), `zip`, and `dpkg-deb` or
 * `ar`. The downloads are cached under `build/runtime/`.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    cpSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
    copyFileSync,
    chmodSync
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url)));
const repo = dirname(dirname(here));
const desktop = join(repo, "packages", "desktop");
const client = join(repo, "packages", "client");
const runtime = JSON.parse(readFileSync(join(here, "scripts", "node-runtime.json"), "utf8"));
const cache = join(here, "build", "runtime");
const jniLibs = join(here, "app", "src", "main", "jniLibs");
const assets = join(here, "app", "src", "main", "assets");

function run(command, args, options = {}) {
    const result = spawnSync(command, args, { stdio: "inherit", ...options });
    if (result.status !== 0) {
        throw new Error(`${command} ${args.join(" ")} failed`);
    }
    return result;
}

function tool(name, hint) {
    const home = process.env.HOME ?? "";
    for (const candidate of [name, join(home, ".local", "bin", name)]) {
        if (spawnSync(candidate, ["--version"], { stdio: "ignore" }).status === 0) {
            return candidate;
        }
    }
    throw new Error(`${name} is needed: ${hint}`);
}

const patchelf = tool("patchelf", "pip install --user patchelf");

// --- 1. the Node --------------------------------------------------------------------------------

/** What each library is called inside the APK. The executable is `libnode.so`. */
const renames = {
    "libz.so.1": "libnote_z.so",
    "libcares.so": "libnote_cares.so",
    "libsqlite3.so": "libnote_sqlite3.so",
    "libcrypto.so.3": "libnote_crypto.so",
    "libssl.so.3": "libnote_ssl.so",
    "libicui18n.so.78": "libnote_icui18n.so",
    "libicuuc.so.78": "libnote_icuuc.so",
    "libicudata.so.78": "libnote_icudata.so",
    // Not a system library an app may link, so its own name cannot collide with anything.
    "libc++_shared.so": "libc++_shared.so"
};

async function fetchPinned(entry) {
    const file = join(cache, "debs", entry.file.split("/").pop());
    if (!existsSync(file)) {
        mkdirSync(dirname(file), { recursive: true });
        const response = await fetch(new URL(entry.file, runtime.mirror));
        if (!response.ok) {
            throw new Error(
                `${entry.package} ${entry.version}: ${response.status}. Termux keeps only current versions; bump the pin in node-runtime.json.`
            );
        }
        writeFileSync(file, Buffer.from(await response.arrayBuffer()));
    }
    const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
    if (sha !== entry.sha256) {
        rmSync(file);
        throw new Error(`${entry.package}: expected sha256 ${entry.sha256}, got ${sha}`);
    }
    return file;
}

function extract(deb, into) {
    mkdirSync(into, { recursive: true });
    if (spawnSync("dpkg-deb", ["--version"], { stdio: "ignore" }).status === 0) {
        run("dpkg-deb", ["-x", deb, into]);
        return;
    }
    const scratch = join(into, ".ar");
    mkdirSync(scratch, { recursive: true });
    run("ar", ["x", deb], { cwd: scratch });
    const data = readdirSync(scratch).find((name) => name.startsWith("data.tar"));
    run("tar", ["-xf", join(scratch, data), "-C", into]);
    rmSync(scratch, { recursive: true });
}

async function stageNode(abi) {
    const root = join(cache, abi);
    rmSync(root, { recursive: true, force: true });
    for (const entry of runtime.abis[abi]) {
        extract(await fetchPinned(entry), root);
    }
    const usr = join(root, "data", "data", "com.termux", "files", "usr");
    const out = join(jniLibs, abi);
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });

    const place = (from, name) => {
        const target = join(out, name);
        copyFileSync(from, target);
        chmodSync(target, 0o755);
        for (const [needed, renamed] of Object.entries(renames)) {
            if (needed !== renamed) {
                spawnSync(patchelf, ["--replace-needed", needed, renamed, target]);
            }
        }
        // The libraries sit beside each other in the app's native library directory, which the app
        // also names in LD_LIBRARY_PATH; the Termux prefix this was built for does not exist here.
        run(patchelf, ["--set-rpath", "$ORIGIN", target]);
        return target;
    };
    place(join(usr, "bin", "node"), "libnode.so");
    for (const [needed, renamed] of Object.entries(renames)) {
        const target = place(join(usr, "lib", needed), renamed);
        if (needed !== renamed) {
            run(patchelf, ["--set-soname", renamed, target]);
        }
    }
    const tunnelTarget = abi === "arm64-v8a" ? "android-arm64" : "android-x64";
    const tunnel = join(desktop, "tunnel", "bin", tunnelTarget, "note-tunnel");
    if (existsSync(tunnel)) {
        copyFileSync(tunnel, join(out, "libnotetunnel.so"));
        chmodSync(join(out, "libnotetunnel.so"), 0o755);
    } else {
        console.warn(
            `no ${tunnelTarget} tunnel; run node packages/desktop/scripts/tunnel.mjs ${tunnelTarget}. The VPN will be unavailable.`
        );
    }
    console.log(`${abi}: ${readdirSync(out).length} native files`);
}

// --- 3. the payload -----------------------------------------------------------------------------

/** The runtime packages the core imports, found the way Node would find them from the desktop package. */
function closure() {
    const seen = new Map();
    const visit = (name, from) => {
        let dir = from;
        for (;;) {
            const candidate = join(dir, "node_modules", name);
            if (existsSync(join(candidate, "package.json"))) {
                if (seen.has(name)) {
                    return;
                }
                seen.set(name, candidate);
                const manifest = JSON.parse(readFileSync(join(candidate, "package.json"), "utf8"));
                for (const dependency of Object.keys(manifest.dependencies ?? {})) {
                    visit(dependency, candidate);
                }
                for (const dependency of Object.keys(manifest.optionalDependencies ?? {})) {
                    const at = join(candidate, "node_modules", dependency);
                    if (existsSync(at) || existsSync(join(repo, "node_modules", dependency))) {
                        visit(dependency, candidate);
                    }
                }
                return;
            }
            const parent = dirname(dir);
            if (parent === dir) {
                throw new Error(`cannot find ${name} from ${from}`);
            }
            dir = parent;
        }
    };
    const manifest = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8"));
    for (const dependency of Object.keys(manifest.dependencies)) {
        // The desktop app's updater is Electron's, and nothing on the Android path imports it.
        if (dependency !== "electron-updater") {
            visit(dependency, desktop);
        }
    }
    return seen;
}

/** Copies a package without what only a developer or a browser needs. */
function copyPackage(from, to) {
    cpSync(from, to, {
        recursive: true,
        dereference: true,
        filter: (source) => {
            const rel = relative(from, source);
            if (rel.split("/").includes("node_modules")) {
                return false;
            }
            if (/\.(map|d\.ts|d\.mts|d\.cts|md|tsbuildinfo)$/.test(source)) {
                return false;
            }
            // Loro ships four builds; Node reads the `nodejs` one.
            if (/loro-crdt$/.test(from) && /^(web|bundler|base64)(\/|$)/.test(rel)) {
                return false;
            }
            return !/^(src|test|tests|docs|examples)(\/|$)/.test(rel) || rel.startsWith("dist");
        }
    });
}

function stagePayload() {
    const dist = join(desktop, "dist", "android", "main.js");
    const shell = join(client, "dist", "index.html");
    if (!existsSync(dist) || !existsSync(shell)) {
        throw new Error("Build first: npm run build (the desktop dist and the client dist are both packed).");
    }
    const payload = join(here, "build", "payload");
    rmSync(payload, { recursive: true, force: true });
    mkdirSync(payload, { recursive: true });
    const app = join(payload, "app");
    cpSync(join(desktop, "dist"), join(app, "dist"), {
        recursive: true,
        filter: (source) => !/\.(map|d\.ts)$/.test(source)
    });
    writeFileSync(join(app, "package.json"), JSON.stringify({ name: "@note/desktop", type: "module", private: true }));
    const modules = join(app, "node_modules");
    for (const [name, from] of closure()) {
        copyPackage(from, join(modules, name));
    }
    cpSync(join(client, "dist"), join(payload, "shell"), { recursive: true });

    mkdirSync(assets, { recursive: true });
    const zip = join(assets, "payload.zip");
    rmSync(zip, { force: true });
    run("zip", ["-q", "-r", "-9", zip, "app", "shell"], { cwd: payload });
    const sha = createHash("sha256").update(readFileSync(zip)).digest("hex");
    writeFileSync(join(assets, "payload.sha"), `${sha}\n`);
    console.log(`payload: ${(statSync(zip).size / 1e6).toFixed(1)} MB, ${sha.slice(0, 12)}`);
}

const abis = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
for (const abi of abis.length > 0 ? abis : Object.keys(runtime.abis)) {
    await stageNode(abi);
}
if (!process.argv.includes("--no-payload")) {
    stagePayload();
}
