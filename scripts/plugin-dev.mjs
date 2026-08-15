import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

/**
 * `vite build --watch` for one plugin, restarted when its **manifest** changes.
 *
 * Vite reads `vite.config.ts` once, at startup. A plugin's config imports `./manifest` and hands the
 * object to `notePlugin()`, which writes it into `dist/plugin.json` on every rebuild — so a watcher
 * started before a manifest was edited goes on emitting the *old* manifest for as long as it runs,
 * and does it on every rebuild, including ones triggered by an unrelated change to shared code.
 *
 * That is worse than merely not picking the change up. A manifest edited, built by hand and synced
 * correctly is silently reverted the next time anything in the plugin's source graph moves: the
 * bundle in `dist` implements a container type that the `plugin.json` beside it no longer declares,
 * `plugins:sync` publishes the pair, and the shell refuses to load the plugin at all — with an error
 * naming a type whose declaration is right there in `manifest.ts`.
 *
 * So: watch the two files Vite will not, and start a new build process when one of them changes.
 */
const cwd = process.cwd();
const watched = ["manifest.ts", "vite.config.ts"].map((name) => resolve(cwd, name)).filter((path) => existsSync(path));
const label = cwd.split("/").at(-1);

/** @type {import("node:child_process").ChildProcess | undefined} */
let child;
let restarting = false;

function start() {
    child = spawn("npx", ["vite", "build", "--watch"], { cwd, stdio: "inherit" });
    child.on("exit", (code, signal) => {
        if (restarting) {
            restarting = false;
            start();
            return;
        }
        // Vite gave up on its own: pass the verdict on, so the dev supervisor reports it like any
        // other child rather than showing a plugin that quietly stopped rebuilding.
        process.exit(code ?? (signal ? 1 : 0));
    });
}

/** Coalesced: an editor writing a file produces several events, and each would be a restart. */
let pending;
for (const path of watched) {
    watch(path, () => {
        clearTimeout(pending);
        pending = setTimeout(() => {
            if (!child || restarting) {
                return;
            }
            process.stdout.write(`[${label}] manifest changed — restarting the build\n`);
            restarting = true;
            child.kill("SIGTERM");
        }, 150);
    });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
        restarting = false;
        child?.kill(signal);
    });
}

start();
