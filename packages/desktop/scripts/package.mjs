import { spawnSync } from "node:child_process";
import { cpSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * Packages the desktop app.
 *
 * Steps that have to happen in this order and are easy to get wrong separately:
 *
 * 1. **Copy the client's build in.** The installer carries a shell so that a fresh installation has
 *    something to draw before it has ever reached a server (ADR 0002). It is copied rather than
 *    referenced because `electron-builder` packs a directory, and a symlink into a sibling workspace
 *    is not one.
 * 2. **Run `electron-builder`** with whatever targets were asked for — `--win`, `--linux`, `--dir`.
 * 3. **Check what came out**, with `verify-package.mjs`: every module the packaged app imports has to
 *    be inside the package. This is last rather than first because it is the only step that can see
 *    the artefact, and the artefact is the only place the answer lives — the workspace resolves
 *    imports that `electron-builder` does not copy, so a build can be green everywhere else and
 *    still produce an installer that dies on its first import.
 *
 * It refuses to run without a client build rather than shipping an installer with no floor under it,
 * which would look fine until the first time somebody opened it away from the network.
 */
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const clientDist = join(root, "..", "client", "dist");
const shell = join(root, "shell");

if (!existsSync(join(clientDist, "index.html"))) {
    console.error("No client build to package. Run `npm run build` first.");
    process.exit(1);
}

rmSync(shell, { recursive: true, force: true });
cpSync(clientDist, shell, { recursive: true });

/*
 * What this installer knows about the instance it is for (ADR 0101).
 *
 * An installer is published *to* an instance and downloaded *from* it, so the address is a fact the
 * build has and the person running it should not have to retype.
 *
 * Written **beside the compiled main process** rather than compiled into it, because the same
 * `dist/` is packaged for more than one instance — see `src/build-defaults.ts`. Always written, so
 * that a build for one server can never leave the previous build's answer lying next to it: with no
 * `NOTE_SERVER_URL` this is `{}`, which is the first-run page as it has always been.
 */
const serverUrl = (process.env.NOTE_SERVER_URL ?? "").trim();
if (serverUrl) {
    let parsed;
    try {
        // Parsed here, where the failure is a build that stops, rather than in an installed app where
        // it is a field prefilled with something that cannot be connected to.
        parsed = new URL(serverUrl);
    } catch {
        console.error(`NOTE_SERVER_URL is not a URL: ${serverUrl}`);
        process.exit(1);
    }
    // And held to the rule the app applies at `note:configure`: https, or loopback.
    if (parsed.protocol !== "https:" && !["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname)) {
        console.error(`NOTE_SERVER_URL has to be https, or on this machine: ${serverUrl}`);
        process.exit(1);
    }
}
const defaults = serverUrl ? { url: serverUrl } : {};
writeFileSync(join(root, "dist", "build-defaults.json"), `${JSON.stringify(defaults, undefined, 4)}\n`);
console.log(serverUrl ? `Built for ${serverUrl}.` : "Built with no server configured; the app will ask on first run.");

const asked = process.argv.slice(2);

const result = spawnSync("npx", ["electron-builder", ...asked], {
    cwd: root,
    stdio: "inherit",
    env: process.env
});
if (result.status !== 0) {
    process.exit(result.status ?? 1);
}

const verified = spawnSync("node", [join(root, "scripts", "verify-package.mjs")], {
    cwd: root,
    stdio: "inherit"
});
process.exit(verified.status ?? 1);
