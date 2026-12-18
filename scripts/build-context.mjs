import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * What the two container builds — `build-desktop.mjs` and `build-android-docker.mjs` — both need
 * before they can do anything of their own: where the repository is, what the operator typed, where
 * the artefacts go, and how a build that fails takes the process down with it.
 *
 * It exists because both scripts had written it out themselves, identically enough that jscpd
 * reported the pair as one clone the moment the desktop script's preamble grew by a few lines. The
 * duplication was real rather than a look-alike: same four lines, same meaning, and a third script
 * of this kind would have written them a third time.
 */

/** The repository root, from this file's own location. */
export const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

/** What the operator typed after the script's name. */
export const args = process.argv.slice(2);

/**
 * The value after `--name`, or `undefined` when it was not given at all.
 *
 * The difference matters to a caller that treats "not given" and "given as empty" differently —
 * `--server ""` asks the desktop build for an installer with no address, where leaving `--server`
 * out asks for this checkout's own.
 */
export function flag(name) {
    const at = args.indexOf(name);
    return at === -1 ? undefined : (args[at + 1] ?? "");
}

/** Whether `--name` was given at all, for the flags that are switches rather than values. */
export function has(name) {
    return args.includes(name);
}

/** `dist/<name>`, created if it is not there. The artefacts land in it directly. */
export function distDir(name) {
    const dir = resolve(repoRoot, "dist", name);
    mkdirSync(dir, { recursive: true });
    return dir;
}

/**
 * Runs a command from the repository root with its output on this terminal, and exits with its
 * status if it fails. A build is the whole of what these scripts do, so there is nothing to carry
 * on with.
 */
export function runOrExit(command, commandArgs) {
    const result = spawnSync(command, commandArgs, { cwd: repoRoot, stdio: "inherit" });
    if (result.status !== 0) {
        process.exit(result.status ?? 1);
    }
}
