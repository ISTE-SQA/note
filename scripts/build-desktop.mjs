import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

/**
 * Builds the Windows installer in a container, so a machine with only Docker can produce one.
 *
 * Two commands, wrapped because nobody should have to remember the second one's mount: build the
 * image, then run it with an output directory bound to `/out`. Artefacts land in `dist/desktop/`.
 *
 * It is **not** part of `npm run check`. It takes minutes, it needs several gigabytes of disk for
 * Wine, and it has no bearing on whether the tree is correct — which is what the gate is for.
 */
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const out = resolve(root, "dist", "desktop");
const tag = "note/desktop-build:local";

mkdirSync(out, { recursive: true });

const run = (command, args) => {
    const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
    if (result.status !== 0) {
        process.exit(result.status ?? 1);
    }
};

run("docker", ["build", "-f", "infra/docker/Dockerfile.desktop", "-t", tag, "."]);
run("docker", ["run", "--rm", "-v", `${out}:/out`, tag]);

console.log(`\nInstallers are in ${join("dist", "desktop")}.`);
