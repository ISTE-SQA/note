import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

/**
 * Builds the Windows installer in a container, so a machine with only Docker can produce one.
 *
 * Wrapped because nobody should have to remember the flags: it builds the image's `artifacts` stage
 * and writes it straight into `dist/desktop/`.
 *
 * It is **not** part of `npm run check`. It takes minutes, it needs several gigabytes of disk for
 * Wine, and it has no bearing on whether the tree is correct — which is what the gate is for.
 */
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const out = resolve(root, "dist", "desktop");

mkdirSync(out, { recursive: true });

const run = (command, args) => {
    const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
    if (result.status !== 0) {
        process.exit(result.status ?? 1);
    }
};

/**
 * One command, and the artefacts land on the host directly.
 *
 * `--output type=local` writes the final stage's filesystem straight to a directory instead of
 * committing it as an image and copying out of a container. That matters for more than tidiness:
 * exporting the image means unpacking a layer containing a 100 MB installer into the daemon's
 * snapshot store, which is a second full copy on a disk that has just held the build — the first
 * attempt at this failed with `no space left on device` *after* the installer had been built. It also
 * ends the root-owned-output problem, because nothing runs as root: the files arrive owned by
 * whoever ran the build, rather than as a `dist/desktop` the next build cannot delete.
 */
run("docker", [
    "build",
    "-f",
    "infra/docker/Dockerfile.desktop",
    "--target",
    "artifacts",
    "--output",
    `type=local,dest=${out}`,
    "."
]);

console.log(`\nInstallers are in ${join("dist", "desktop")}.`);
