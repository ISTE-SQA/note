#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, watch } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Every frontend bundle in the stack, rebuilt **when its sources change** rather than watched.
 *
 * ### What this replaces, and why
 *
 * One `vite build --watch` per plugin, plus one for the shell: fifteen processes, each holding its
 * bundle graph resident for the life of the stack. Measured 2026-09-01, minutes after a clean start:
 *
 * ```
 * hylimo   1708 MB     rocketchat 1273 MB   mail     1077 MB   file       948 MB
 * client   1626 MB     calendar   1200 MB   document 1060 MB   directory  388 MB
 * excalidraw 1606 MB   chat       1138 MB   mediawiki 985 MB   probe      349 MB
 * table    1106 MB     literature 1088 MB   workflow  982 MB
 * ```
 *
 * **16 GB, resident, permanently, on a 33 GB machine.** The obvious defence — capping the heap — had
 * already been tried and measured: `--max-old-space-size=512` took excalidraw from 1.78 GB to
 * 1.70 GB, because Rolldown is Rust and the module graph it holds is native allocation V8's ceiling
 * does not govern. So the question became what the 16 GB was actually buying, and the answer is a
 * second:
 *
 * ```
 *                    cold `vite build`      warm watcher rebuild
 *   file             1.6 s                  0.8 s
 *   client           1.9 s                  1.0 s
 *   hylimo           3.2 s (the worst)      —
 *   probe            0.5 s                  —
 * ```
 *
 * A watcher costs about a gigabyte, for ever, to save about a second, sometimes. Every plugin in the
 * repo builds cold in under three and a half seconds, most of them in under two — because Vite's
 * dependency pre-bundling and the workspace's own `tsc -b` output are already on disk, and a cold
 * build is reading them rather than recomputing them.
 *
 * So: **no resident build processes at all.** One supervisor holding some inotify watches, and a
 * `vite build` spawned when something actually changes, which exits and gives its memory back. Idle
 * cost is a few megabytes; peak is {@link concurrency} builds at once, for as long as they take.
 *
 * ### What it watches, which is not simply the plugin's own directory
 *
 * A plugin's bundle contains `@note/ui`, `@note/editor-document` and the rest, so a change in a
 * shared package has to rebuild everything that depends on it — the old watchers got that for free
 * by following the module graph. The dependency edges are read out of the package.json files, and
 * **which directory of a shared package to watch is read out of its `exports`**: `@note/ui` and
 * `@note/editor-document` publish `./src/*.ts` and are watched at the source, while `@note/protocol`,
 * `@note/plugin-api`, `@note/editor-model` and `@note/container-model` publish `./dist` and are
 * watched there — the signal for those is `tsc -b --watch` finishing, not the keystroke.
 *
 * Getting that backwards is silent: the build succeeds, against the previous version of the package.
 *
 * ### What it does not do any more, and does not need to
 *
 * `scripts/plugin-dev.mjs` used to restart a plugin's watcher when `manifest.ts` or `vite.config.ts`
 * changed, because Vite reads its config once at startup — so a watcher started before a manifest
 * was edited went on emitting the *old* `plugin.json` on every rebuild, including rebuilds triggered
 * by unrelated changes to shared code. That is the "a plugin does not declare its own type" failure
 * that was chased three times. **Every build here is a new process**, so it reads the config it is
 * being run against and the whole class of bug is gone rather than defended against.
 *
 * It also cannot leak: the thing that leaked was a long-lived watcher whose wrapper got the signal.
 * A build that is orphaned exits by itself within seconds, because finishing is what it does.
 */

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");

const reset = "[0m";
const green = "[32m";
const yellow = "[33m";
const cyan = "[36m";

/**
 * Everything with a bundle, in the order the log used to report it.
 *
 * `label` is what appears in the log and what `--plugins=` names; `dir` is where `vite build` runs.
 * The two names that do not match their directory are historical and stay that way: `chat` is the
 * RocketChat plugin and `agent` is the assistant's, which is `@note/plugin-chat`.
 */
export const targets = [
    { label: "shell-build", dir: "packages/client", color: green, marker: "dist/index.html", shell: true },
    { label: "calendar", dir: "packages/plugins/calendar", color: yellow },
    { label: "directory", dir: "packages/plugins/directory", color: yellow },
    { label: "document", dir: "packages/plugins/document", color: yellow },
    { label: "drawing", dir: "packages/plugins/excalidraw", color: yellow },
    { label: "file", dir: "packages/plugins/file", color: yellow },
    { label: "hylimo", dir: "packages/plugins/hylimo", color: yellow },
    { label: "literature", dir: "packages/plugins/literature", color: yellow },
    { label: "probe", dir: "packages/plugins/probe", color: yellow },
    { label: "table", dir: "packages/plugins/table", color: yellow },
    { label: "mail", dir: "packages/plugins/mail", color: yellow },
    { label: "chat", dir: "packages/plugins/rocketchat", color: yellow },
    { label: "wiki", dir: "packages/plugins/mediawiki", color: yellow },
    { label: "workflow", dir: "packages/plugins/workflow", color: yellow },
    { label: "agent", dir: "packages/plugins/chat", color: yellow }
];

/** The labels `--plugins=` may name: everything except the shell, which is not optional. */
export const buildable = targets.filter((target) => !target.shell).map((target) => target.label);

/**
 * How many builds run at once.
 *
 * The peak matters here in a way it never did with watchers, because a change to `@note/ui` queues
 * all fifteen at once. Three of them is 3–6 GB for a few seconds against 16 GB for the afternoon,
 * and the whole fan-out finishes in about eight — a number nobody waits for, since it is the plugins
 * you are not looking at that make up the tail.
 */
const concurrency = 3;

/** How long a burst of file events is allowed to settle. An editor's save is several of them. */
const settleMs = 200;

/** Directories a change in is never a reason to build: our own output, and things nothing imports. */
const ignored = new Set(["dist", "node_modules", "test-results", ".tmp", ".turbo", "coverage"]);

function read(path) {
    try {
        return JSON.parse(readFileSync(path, "utf8"));
    } catch {
        return undefined;
    }
}

/**
 * Where a workspace package's importable files live: `src` for one that publishes its source,
 * `dist` for one that publishes `tsc -b` output.
 *
 * Read off `exports` rather than assumed, because the repo does both and the two are not
 * interchangeable — see the note at the top of this file.
 */
function watchedDirOf(packageDir) {
    const manifest = read(join(root, packageDir, "package.json"));
    const declared = JSON.stringify({ exports: manifest?.exports, main: manifest?.main, module: manifest?.module });
    const want = /\.\/dist\//.test(declared) || /"\.\/dist/.test(declared) ? "dist" : "src";
    const path = join(root, packageDir, want);
    return existsSync(path) ? path : undefined;
}

/** Every `@note/*` package in the workspace, by name. */
function workspacePackages() {
    const found = new Map();
    for (const parent of ["packages", "packages/plugins"]) {
        for (const entry of readdirSync(join(root, parent), { withFileTypes: true })) {
            if (!entry.isDirectory()) {
                continue;
            }
            const dir = `${parent}/${entry.name}`;
            const manifest = read(join(root, dir, "package.json"));
            if (manifest?.name) {
                found.set(manifest.name, dir);
            }
        }
    }
    return found;
}

/**
 * The `@note/*` packages a target's bundle can contain, transitively.
 *
 * Transitive because the edges are real: a plugin imports `@note/ui`, which imports `@note/protocol`,
 * whose `dist` is what `tsc -b --watch` rewrites. A direct-dependencies-only map would miss a change
 * to a package that only reaches the bundle through another one, and would miss it *silently* — the
 * build would run later for some unrelated reason and pick it up, which is the worst version of this
 * to debug.
 */
function dependenciesOf(dir, packages, seen = new Set()) {
    const manifest = read(join(root, dir, "package.json"));
    const direct = Object.keys({ ...manifest?.dependencies, ...manifest?.devDependencies }).filter((name) =>
        packages.has(name)
    );
    for (const name of direct) {
        if (seen.has(name)) {
            continue;
        }
        seen.add(name);
        dependenciesOf(packages.get(name), packages, seen);
    }
    return seen;
}

/** The newest mtime under a path, or 0. Bounded by the source trees, which are small. */
function newestUnder(path, deadline = Date.now() + 2000) {
    let newest = 0;
    let entries;
    try {
        entries = readdirSync(path, { withFileTypes: true });
    } catch {
        return 0;
    }
    for (const entry of entries) {
        if (ignored.has(entry.name) || Date.now() > deadline) {
            continue;
        }
        const child = join(path, entry.name);
        try {
            newest = Math.max(newest, entry.isDirectory() ? newestUnder(child, deadline) : statSync(child).mtimeMs);
        } catch {
            // Vanished between the listing and the stat; it cannot be the newest thing here.
        }
    }
    return newest;
}

function mtimeOf(path) {
    try {
        return statSync(path).mtimeMs;
    } catch {
        return 0;
    }
}

// --- the queue --------------------------------------------------------------------------------

/** @type {Map<string, {target: object, queued: boolean, running: import("node:child_process").ChildProcess | undefined, again: boolean}>} */
const state = new Map();
const queue = [];
let running = 0;
let stopping = false;

function say(target, line) {
    process.stdout.write(`${target.color}[${target.label}]${reset} ${line}\n`);
}

function note(line) {
    process.stdout.write(`${cyan}[builds]${reset} ${line}\n`);
}

function enqueue(target) {
    const entry = state.get(target.label);
    if (!entry) {
        return;
    }
    if (entry.running) {
        // Already building, and the sources have moved again underneath it. One more pass after this
        // one, not one per event: what matters is that the last state of the tree gets built.
        entry.again = true;
        return;
    }
    if (entry.queued) {
        return;
    }
    entry.queued = true;
    queue.push(target);
    pump();
}

function pump() {
    while (!stopping && running < concurrency && queue.length > 0) {
        build(queue.shift());
    }
}

function build(target) {
    const entry = state.get(target.label);
    entry.queued = false;
    running += 1;
    const started = Date.now();
    const child = spawn(join(root, "node_modules/.bin/vite"), ["build"], {
        cwd: join(root, target.dir),
        stdio: ["ignore", "pipe", "pipe"],
        // Its own group, so a shutdown reaches whatever the build spawned for itself.
        detached: true
    });
    entry.running = child;

    // Vite's own "built in 1.6s" is the line worth keeping; the rest of a successful build is banner
    // and chunk table, which fifteen times over is what made the old log unreadable.
    const keep = (chunk) => {
        for (const line of chunk.toString().split("\n")) {
            // eslint-disable-next-line no-control-regex -- Vite colours its own output; this is the escape.
            const text = line.replace(/\[[0-9;]*m/g, "").trim();
            if (text.length === 0 || /^(vite v|✓ \d+ modules|dist\/|computing gzip|building for)/.test(text)) {
                continue;
            }
            if (/^✓ built in/.test(text)) {
                continue;
            }
            say(target, text);
        }
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);

    child.on("exit", (code, signalName) => {
        entry.running = undefined;
        running -= 1;
        if (stopping) {
            return;
        }
        if (code === 0) {
            say(target, `built in ${Date.now() - started}ms.`);
        } else {
            // Said and survived. A plugin that will not compile is a thing you are in the middle of
            // fixing; it is not a reason for the server, the shell and thirteen other plugins to stop.
            say(target, `build failed (${signalName ?? `exit ${code}`}); the previous bundle is still being served`);
        }
        if (entry.again) {
            entry.again = false;
            enqueue(target);
        }
        pump();
    });
}

/**
 * Everything below runs only when this file is **executed**, never when it is imported.
 *
 * `dev.mjs` imports {@link targets} and {@link buildable} to validate `--plugins=` and to answer
 * `--dry-run`. Before this guard existed, that import started the watches and queued nine builds —
 * so `--dry-run`, whose entire promise is that it starts nothing, started the most expensive thing
 * in the stack.
 */
function main() {
    // --- what is watched --------------------------------------------------------------------------

    const chosen = chosenPlugins();
    /** Kept warm on purpose: a `vite build --watch` for these, at about a gigabyte each. */
    const warm = warmTargets();

    const active = targets.filter((target) => target.shell || !chosen || chosen.has(target.label));
    for (const target of active) {
        state.set(target.label, { target, queued: false, running: undefined, again: false });
    }

    const { watchers, dependents } = watchSources(active);

    // --- warm watchers, for the one target somebody is living in ----------------------------------

    /**
     * `--warm=shell-build` keeps the old behaviour for a named target.
     *
     * The trade is stated rather than hidden: about a gigabyte for a rebuild that is roughly half as
     * long. For a session spent on the shell's CSS — where the loop is edit, rebuild, reload, look — that
     * is worth paying for one target. It is not worth paying fifteen times, which is where this started.
     */
    const warmed = keepWarm(active, warm);

    // --- the first pass ---------------------------------------------------------------------------

    /**
     * Builds what is out of date, and nothing else.
     *
     * With watchers, every start was fifteen full builds because a watcher builds once before it starts
     * watching. Here a restart on a warm tree costs a directory walk: `dist` is either newer than every
     * input or it is not.
     */
    queueStale(active, warm, dependents);

    const stale = queue.length;
    note(
        `watching ${active.length} bundle${active.length === 1 ? "" : "s"}; ` +
            `${stale === 0 ? "all up to date" : `${stale} to build`}` +
            `${warmed.length > 0 ? `, ${warm.size} kept warm (~1 GB each)` : ""}`
    );

    // --- shutdown ---------------------------------------------------------------------------------

    handleShutdown(watchers, warmed);

    pump();
}

/** The `--plugins=` selection, an empty set for `--no-plugins`, and undefined for every plugin. */
function chosenPlugins() {
    const flag = process.argv.slice(2).find((arg) => arg.startsWith("--plugins="));
    if (process.argv.includes("--no-plugins")) {
        return new Set();
    }
    return flag ? new Set(flag.slice("--plugins=".length).split(",").filter(Boolean)) : undefined;
}

/** The labels named by `--warm=`. */
function warmTargets() {
    const flag = process.argv.slice(2).find((arg) => arg.startsWith("--warm="));
    return new Set(flag ? flag.slice("--warm=".length).split(",").filter(Boolean) : []);
}

/**
 * Adds one watch to `watchers`, tolerating a path that is not there — a package with no `public/`,
 * say. `onChange` runs for any change outside the ignored top-level names.
 */
function observeInto(watchers, path, recursive, onChange) {
    if (!existsSync(path)) {
        return;
    }
    try {
        const handle = watch(path, { recursive }, (_event, name) => {
            const first = String(name ?? "").split("/")[0];
            if (ignored.has(first)) {
                return;
            }
            onChange();
        });
        // Deliberately **not** unreffed. These are the only thing holding this process open, and a
        // supervisor that exits the moment its first pass finishes is a stack whose plugins silently
        // stop rebuilding — the exact failure the whole file exists to avoid.
        watchers.push(handle);
    } catch (error) {
        note(`could not watch ${path}: ${error.message}`);
    }
}

/**
 * The `changed(label, why)` the watches call: each call is remembered, and the batch is queued
 * together once nothing has moved for `settleMs`.
 */
function settler(active) {
    /** Labels whose sources moved since the last tick, flushed together. */
    let touched = new Set();
    let settling;

    return function changed(label, why) {
        touched.add(`${label}\u0000${why}`);
        clearTimeout(settling);
        settling = setTimeout(() => {
            const batch = touched;
            touched = new Set();
            for (const item of batch) {
                const [label, why] = item.split("\u0000");
                const target = active.find((candidate) => candidate.label === label);
                if (target) {
                    enqueue(target, why);
                }
            }
        }, settleMs);
    };
}

/**
 * Watches each active target's own sources and the shared packages it depends on, queuing a build
 * a moment after its inputs settle. Answers with the watch handles, and with which targets each
 * shared directory feeds.
 */
function watchSources(active) {
    const packages = workspacePackages();
    const watchers = [];

    const observe = (path, recursive, onChange) => observeInto(watchers, path, recursive, onChange);
    const changed = settler(active);

    /** Which targets a shared package's directory feeds, so one watch can queue several builds. */
    const dependents = new Map();

    for (const target of active) {
        const own = join(root, target.dir);
        // The target's own sources. `src` and `public` recursively, and the top level for the files that
        // decide how the bundle is made — `vite.config.ts`, `manifest.ts`, `index.html`, `package.json`.
        // The top-level watch is not recursive, and `dist` is filtered out of it: the build writes there,
        // and a build that queues itself is a stack that never idles.
        observe(join(own, "src"), true, () => changed(target.label));
        observe(join(own, "public"), true, () => changed(target.label));
        observe(own, false, () => changed(target.label));

        for (const name of dependenciesOf(target.dir, packages)) {
            const dir = watchedDirOf(packages.get(name));
            if (!dir) {
                continue;
            }
            if (!dependents.has(dir)) {
                dependents.set(dir, { labels: new Set() });
            }
            dependents.get(dir).labels.add(target.label);
        }
    }

    for (const [dir, { labels }] of dependents) {
        observe(dir, true, () => {
            for (const label of labels) {
                changed(label);
            }
        });
    }

    return { watchers, dependents };
}

/** A resident `vite build --watch` for each `--warm=` target, taken out of the one-shot queue. */
function keepWarm(active, warm) {
    const warmed = [];
    for (const target of active) {
        if (!warm.has(target.label)) {
            continue;
        }
        state.delete(target.label);
        const child = spawn(join(root, "node_modules/.bin/vite"), ["build", "--watch"], {
            cwd: join(root, target.dir),
            stdio: ["ignore", "pipe", "pipe"],
            detached: true
        });
        const relay = (chunk) => {
            for (const line of chunk.toString().split("\n")) {
                if (line.trim().length > 0) {
                    say(target, line.trim());
                }
            }
        };
        child.stdout.on("data", relay);
        child.stderr.on("data", relay);
        warmed.push(child);
    }
    return warmed;
}

/** Queues every target whose `dist` marker is older than its newest input. */
function queueStale(active, warm, dependents) {
    for (const target of active) {
        if (warm.has(target.label)) {
            continue;
        }
        const own = join(root, target.dir);
        const marker = mtimeOf(join(own, target.marker ?? "dist/plugin.json"));
        if (marker === 0) {
            enqueue(target);
            continue;
        }
        let newest = newestUnder(join(own, "src"));
        for (const name of ["vite.config.ts", "manifest.ts", "index.html", "package.json"]) {
            newest = Math.max(newest, mtimeOf(join(own, name)));
        }
        for (const [dir, { labels }] of dependents) {
            if (labels.has(target.label)) {
                newest = Math.max(newest, newestUnder(dir));
            }
        }
        if (newest > marker) {
            enqueue(target);
        }
    }
}

/** Sends a signal to a build's whole process group, or to the child itself when that fails. */
export function signal(child, sig) {
    if (!child?.pid) {
        return;
    }
    try {
        process.kill(-child.pid, sig);
    } catch {
        try {
            child.kill(sig);
        } catch {
            // Already gone, which is what was being asked for.
        }
    }
}

/** Stops the watches and signals every build on SIGINT, SIGTERM and SIGHUP, and on exit. */
function handleShutdown(watchers, warmed) {
    function stop() {
        if (stopping) {
            return;
        }
        stopping = true;
        for (const handle of watchers) {
            try {
                handle.close();
            } catch {
                // Closing a watcher that is already closed is not a problem worth a line.
            }
        }
        const live = [...warmed, ...[...state.values()].map((entry) => entry.running)].filter(Boolean);
        for (const child of live) {
            signal(child, "SIGTERM");
        }
        setTimeout(() => {
            for (const child of live) {
                signal(child, "SIGKILL");
            }
            process.exit(0);
        }, 2000).unref();
        if (live.length === 0) {
            process.exit(0);
        }
    }

    for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
        process.on(name, stop);
    }
    // However this process ends, the build it spawned is signalled. `exit` handlers must be synchronous,
    // so this is the SIGTERM only — and a one-shot build that ignores it exits by itself in seconds.
    process.on("exit", () => {
        for (const entry of state.values()) {
            signal(entry.running, "SIGTERM");
        }
        for (const child of warmed) {
            signal(child, "SIGTERM");
        }
    });
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
    main();
}
