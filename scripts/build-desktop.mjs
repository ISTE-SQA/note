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
 *
 * ### Which instance it is for
 *
 * `--server <url>` bakes an address into the installer, so the first-run page opens with it already
 * filled in; `--vpn` says that address is only reachable from inside the university network, which
 * opens the VPN section instead of leaving it folded away behind a summary. Both are optional and an
 * installer built without them asks, exactly as it always has.
 *
 * `--server` defaults to `PUBLIC_ORIGIN` — the address this checkout's own instance answers at, and
 * the one `desktop:publish` will be pointed at — because building for a server and publishing to a
 * different one is a mistake nobody would make deliberately. `--server ""` opts out.
 */
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const out = resolve(root, "dist", "desktop");

const args = process.argv.slice(2);
function flag(name) {
    const at = args.indexOf(name);
    return at === -1 ? undefined : (args[at + 1] ?? "");
}
const server = (flag("--server") ?? process.env.PUBLIC_ORIGIN ?? "").trim();
const vpn = args.includes("--vpn");
if (server) {
    let parsed;
    try {
        parsed = new URL(server);
    } catch {
        console.error(`--server is not a URL: ${server}`);
        process.exit(1);
    }
    // The rule `note:configure` applies in the app, applied where the failure is a build that stops:
    // a plaintext address off this machine is one anything on the path can rewrite, and the app,
    // the plugins and every update come from it. An installer that opens on such an address opens on
    // one the app then refuses.
    if (parsed.protocol !== "https:" && !["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname)) {
        console.error(`--server has to be https, or on this machine: ${server}`);
        process.exit(1);
    }
    if (flag("--server") === undefined) {
        console.log(`--server not given; baking in PUBLIC_ORIGIN from the environment: ${server}`);
    }
}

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
    // Empty is meaningful and is passed as such: the Dockerfile's own ARG default is empty too, so an
    // installer built with no server is one that asks, rather than one carrying a stale address.
    "--build-arg",
    `NOTE_SERVER_URL=${server}`,
    "--build-arg",
    `NOTE_VPN_REQUIRED=${vpn ? "1" : ""}`,
    "--output",
    `type=local,dest=${out}`,
    "."
]);

console.log(
    server
        ? `\nInstallers are in ${join("dist", "desktop")}, built for ${server}${vpn ? " (behind the university VPN)" : ""}.`
        : `\nInstallers are in ${join("dist", "desktop")}. No server configured; the app will ask on first run.`
);
