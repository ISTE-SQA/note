import { spawnSync } from "node:child_process";
import { cpSync, existsSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * Packages the desktop app.
 *
 * Two steps that have to happen in this order and are easy to get wrong separately:
 *
 * 1. **Copy the client's build in.** The installer carries a shell so that a fresh installation has
 *    something to draw before it has ever reached a server (ADR 0039). It is copied rather than
 *    referenced because `electron-builder` packs a directory, and a symlink into a sibling workspace
 *    is not one.
 * 2. **Build the VPN helper** for whatever platforms are being packaged (ADR 0048). It is a separate
 *    executable rather than something inside the asar, and `electron-builder.yml` expects to find it
 *    at `tunnel/bin/<os>-<arch>`. Set `NOTE_SKIP_TUNNEL=1` to leave it out; the app then starts
 *    normally and reports that the VPN is unavailable.
 * 3. **Run `electron-builder`** with whatever targets were asked for — `--win`, `--linux`, `--dir`.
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

const asked = process.argv.slice(2);
if (process.env.NOTE_SKIP_TUNNEL !== "1") {
    // `--dir` and no platform flag both mean "this machine", which is what `tunnel.mjs` defaults to.
    const targets = [];
    if (asked.includes("--win")) {
        targets.push("win-x64");
    }
    if (asked.includes("--linux")) {
        targets.push("linux-x64");
    }
    if (asked.includes("--mac")) {
        targets.push(process.arch === "x64" ? "mac-x64" : "mac-arm64");
    }
    const tunnel = spawnSync("node", [join(root, "scripts", "tunnel.mjs"), ...targets], {
        cwd: root,
        stdio: "inherit"
    });
    if (tunnel.status !== 0) {
        console.error("Could not build the VPN helper. Set NOTE_SKIP_TUNNEL=1 to package without it.");
        process.exit(tunnel.status ?? 1);
    }
}

const result = spawnSync("npx", ["electron-builder", ...asked], {
    cwd: root,
    stdio: "inherit",
    env: process.env
});
process.exit(result.status ?? 1);
