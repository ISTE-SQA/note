import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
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
 * filled in. It defaults to `PUBLIC_ORIGIN` — the address this checkout's own instance answers at,
 * and the one `desktop:publish` will be pointed at — because building for a server and publishing to
 * a different one is a mistake nobody would make deliberately.
 *
 * **Read from `.env` as well as from the environment, and required** (2026-12-18). It used to default
 * to `process.env.PUBLIC_ORIGIN` alone and to an empty address when that was unset, which is a
 * default no operator ever chooses: the variable lives in `.env`, npm does not load it, and a shell
 * that has not sourced it builds an installer whose first-run page is blank. 1.0.43 shipped that way
 * and nothing said so louder than one line of build output. So the address is looked up in `.env`
 * too, and a build with no address at all **stops** -- unless `--server ""` says to leave it out,
 * which is now the only way to get an installer that asks.
 */
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const out = resolve(root, "dist", "desktop");

const args = process.argv.slice(2);
function flag(name) {
    const at = args.indexOf(name);
    return at === -1 ? undefined : (args[at + 1] ?? "");
}
/**
 * `PUBLIC_ORIGIN` as this checkout knows it: from the environment if it is there, otherwise out of
 * `.env`, which is where `.env.example` tells an operator to put it and which npm does not load.
 */
function publicOrigin() {
    if (process.env.PUBLIC_ORIGIN) {
        return { value: process.env.PUBLIC_ORIGIN, from: "the environment" };
    }
    try {
        const line = /^ *PUBLIC_ORIGIN *= *(.*)$/m.exec(readFileSync(resolve(root, ".env"), "utf8"));
        const value = line?.[1]?.trim().replace(/^["']|["']$/g, "");
        return value ? { value, from: ".env" } : { value: "", from: ".env" };
    } catch {
        // No .env, which is the normal state of a checkout that deploys nothing.
        return { value: "", from: "nowhere" };
    }
}

const flagged = flag("--server");
const fromCheckout = flagged === undefined ? publicOrigin() : { value: flagged, from: "--server" };
const server = fromCheckout.value.trim();
if (!server && flagged === undefined) {
    console.error(
        [
            "No server address to bake in, and none was asked for.",
            "",
            "  --server <url>        build for that instance",
            "  PUBLIC_ORIGIN=<url>   in the environment or in .env, which is where it belongs",
            '  --server ""           build an installer that asks on first run',
            "",
            "An installer with a blank first-run page is a thing to choose, not to end up with."
        ].join("\n")
    );
    process.exit(1);
}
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
    if (flagged === undefined) {
        console.log(`--server not given; baking in PUBLIC_ORIGIN from ${fromCheckout.from}: ${server}`);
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
    "--output",
    `type=local,dest=${out}`,
    "."
]);

console.log(
    server
        ? `\nInstallers are in ${join("dist", "desktop")}, built for ${server}.`
        : `\nInstallers are in ${join("dist", "desktop")}. No server configured; the app will ask on first run.`
);
