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
 * 2. **Run `electron-builder`** with whatever targets were asked for — `--win`, `--linux`, `--dir`.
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

const result = spawnSync("npx", ["electron-builder", ...process.argv.slice(2)], {
    cwd: root,
    stdio: "inherit",
    env: process.env
});
process.exit(result.status ?? 1);
