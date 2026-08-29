import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
 *
 * ### Killing the build, which is the part that was wrong
 *
 * This spawned `npx vite build --watch` and restarted it with `child.kill("SIGTERM")` — which killed
 * the **npx wrapper** and left the `vite` underneath it reparented to init, watching the same files
 * and writing the same `dist/` for as long as the machine stayed up. Every manifest edit leaked one,
 * and each holds about a gigabyte: by 2026-08-29 there were ten of them, 10 GB, the swap was full and
 * `npm run test:e2e` was being OOM-killed partway through. The orphans were also, of course, still
 * republishing the stale manifest this file exists to prevent — the failure it describes above,
 * caused by its own restart.
 *
 * Two changes, and both are about being able to kill what was started:
 *
 *  - **Vite is spawned directly**, from `node_modules/.bin`, so the process this holds a handle to is
 *    the process doing the work rather than a wrapper in front of it.
 *  - **It gets its own process group** (`detached`), and the group is what is signalled. That covers
 *    whatever the build spawns for itself now or later — a wrapper, a worker pool — without this file
 *    having to know about it. SIGTERM, then SIGKILL two seconds later, because a build watcher that
 *    has been told to stop has nothing to flush and nothing waiting on its exit code.
 *
 * `scripts/strays.mjs` is the backstop for the ones that leaked before this was fixed, and for
 * whatever leaks next: `npm run dev:doctor`.
 */
const cwd = process.cwd();
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vite = resolve(root, "node_modules/.bin/vite");
const watched = ["manifest.ts", "vite.config.ts"].map((name) => resolve(cwd, name)).filter((path) => existsSync(path));
const label = cwd.split("/").at(-1);

/** @type {import("node:child_process").ChildProcess | undefined} */
let child;
let restarting = false;

/** Signals the whole group, and falls back to the process alone if it has already lost its group. */
function signal(target, sig) {
    if (!target?.pid) {
        return;
    }
    try {
        process.kill(-target.pid, sig);
    } catch {
        try {
            target.kill(sig);
        } catch {
            // Already gone, which is the outcome either call was asking for.
        }
    }
}

function stop(target) {
    signal(target, "SIGTERM");
    // Unreffed: a build that stops promptly must not hold this process open for two more seconds.
    setTimeout(() => signal(target, "SIGKILL"), 2000).unref();
}

function start() {
    child = spawn(vite, ["build", "--watch"], { cwd, stdio: "inherit", detached: true });
    const started = child;
    child.on("exit", (code, signalName) => {
        if (restarting) {
            restarting = false;
            start();
            return;
        }
        if (started === child) {
            child = undefined;
        }
        // Vite gave up on its own: pass the verdict on, so the dev supervisor reports it like any
        // other child rather than showing a plugin that quietly stopped rebuilding.
        process.exit(code ?? (signalName ? 1 : 0));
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
            stop(child);
        }, 150);
    });
}

for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(name, () => {
        restarting = false;
        stop(child);
        process.exit(0);
    });
}

// The last line of defence: however this process ends — an uncaught throw, an explicit exit — the
// build it started is signalled. `exit` handlers must be synchronous, so this is the SIGTERM only,
// and `strays.mjs` is what catches a build that ignores it.
process.on("exit", () => signal(child, "SIGTERM"));

start();
