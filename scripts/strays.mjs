import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Development watchers that nothing owns any more.
 *
 * A `vite build --watch` for one plugin holds about **a gigabyte**. There are fourteen of them in a
 * running dev stack, which is what this machine is sized for; what it is not sized for is the same
 * fourteen four times over, and that is what had accumulated by 2026-08-29 — thirty-nine processes,
 * 22 GB, ten of them orphaned, with the swap full and `npm run test:e2e` being OOM-killed partway
 * through. The Playwright run was the thing that fell over and was never the thing that was wrong.
 *
 * They leaked from `plugin-dev.mjs`, which restarts a plugin's build when its manifest changes and
 * did it by sending SIGTERM to the `npx` it had spawned — killing the wrapper and leaving the `vite`
 * underneath it reparented to init. So **every manifest edit leaked a gigabyte**, and a session that
 * touched four manifests leaked eight or ten.
 *
 * And they are not idle. An orphan goes on watching, and goes on **writing `dist/`** — including the
 * `plugin.json` it read at startup, which is the "a plugin does not declare its own type" failure
 * that has been chased three times: a manifest edited, built and synced correctly is republished
 * stale by a watcher nobody knows is running. Freeing the memory is the smaller half of this.
 *
 * ### What counts as a stray
 *
 * **Not "its parent is init"**, which is the tempting test and is wrong here: the dev stack is
 * started detached on purpose ([[note-dev-stack-must-be-detached]]), so a perfectly healthy tree can
 * hang off init. The question is whether anything still *supervises* it, so the answer is computed
 * from the process tree: every descendant of a live supervisor is live, and a watcher belonging to
 * this checkout that is not among them is a stray. That holds however the stack was started.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Matched against **argv tokens**, never against the command line as a string.
 *
 * The first version of this matched `/\bvite\b.*build.*--watch/` against the joined line and listed
 * the interactive shell that was running it, because the words were in the command being typed. A
 * killer that can be aimed by what somebody writes in a terminal is not one to leave lying about, so
 * every predicate below asks about the executable and the arguments separately.
 */
function isSupervisor(argv) {
    return argv.some((arg) => arg.endsWith("scripts/dev.mjs") || arg.endsWith("scripts/plugin-dev.mjs"));
}

/** A build watcher of ours: `node …/node_modules/.bin/vite build --watch`, and nothing else. */
function isWatcher(argv) {
    const [executable, ...args] = argv;
    if (!executable) {
        return false;
    }
    const runner = executable.split("/").at(-1) ?? "";
    if (runner !== "node" && runner !== "vite" && !runner.startsWith("node-")) {
        return false;
    }
    const vite = args.findIndex((arg) => arg === "vite" || arg.endsWith("/vite") || arg.endsWith("/vite.js"));
    const from = runner === "vite" ? -1 : vite;
    if (runner !== "vite" && from < 0) {
        return false;
    }
    const rest = args.slice(from + 1);
    return rest.includes("build") && rest.includes("--watch");
}

function processes() {
    if (process.platform !== "linux") {
        return [];
    }
    const found = [];
    for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) {
            continue;
        }
        const pid = Number(entry);
        try {
            // The comm field is parenthesised and may contain anything, spaces included, so the ppid
            // is read from after the last ')' rather than by splitting the whole line.
            const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
            const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
            const ppid = Number(after[1]);
            const argv = readFileSync(`/proc/${pid}/cmdline`).toString().split("\0").filter(Boolean);
            const command = argv.join(" ");
            let cwd = "";
            try {
                cwd = readlinkSync(`/proc/${pid}/cwd`);
            } catch {
                // Another user's process, or one that exited between the readdir and here.
            }
            found.push({ pid, ppid, argv, command, cwd });
        } catch {
            // Exited while we were reading it. There is nothing to report about a process that is
            // already gone, which is the outcome we wanted for it anyway.
        }
    }
    return found;
}

/** Watchers of this checkout that no live supervisor owns. */
export function strays() {
    const all = processes().filter((entry) => entry.cwd === root || entry.cwd.startsWith(`${root}/`));

    const owned = new Set();
    for (const entry of all) {
        if (!isSupervisor(entry.argv)) {
            continue;
        }
        // Mark the supervisor and everything under it. Depth is bounded by the tree itself; the
        // `seen` set is what stops a cycle, which cannot happen and would hang this if it did.
        const queue = [entry.pid];
        const seen = new Set();
        while (queue.length > 0) {
            const pid = queue.pop();
            if (seen.has(pid)) {
                continue;
            }
            seen.add(pid);
            owned.add(pid);
            for (const child of all) {
                if (child.ppid === pid) {
                    queue.push(child.pid);
                }
            }
        }
    }

    return all.filter((entry) => !owned.has(entry.pid) && isWatcher(entry.argv));
}

/**
 * What this checkout's processes are holding, stray or not.
 *
 * **The question the doctor could not answer.** It was built to find watchers nobody owns, and it is
 * good at that — but on 2026-09-01 the box was at 20 GB with **nothing stray at all**: fourteen live
 * plugin watchers, every one of them a child of the supervisor, doing exactly what they were told.
 * `dev:doctor` said "No abandoned build watchers", which was true and useless.
 *
 * A watcher is 0.4 GB for a small plugin and about 1.9 GB for `hylimo` or `excalidraw`, so a full
 * stack is around 13 GB before anything is asked of it. That is a number worth being able to see
 * without reaching for `htop`, and `npm run dev -- --plugins=<names>` is the thing to do about it.
 */
export function footprint() {
    const mine = processes().filter((entry) => entry.cwd === root || entry.cwd.startsWith(`${root}/`));
    const watchers = mine.filter((entry) => isWatcher(entry.argv));
    const total = mine.reduce((sum, entry) => sum + megabytes(entry.pid), 0);
    return {
        processes: mine.length,
        watchers: watchers.length,
        watcherMegabytes: watchers.reduce((sum, entry) => sum + megabytes(entry.pid), 0),
        megabytes: total
    };
}

function megabytes(pid) {
    try {
        const status = readFileSync(`/proc/${pid}/status`, "utf8");
        return Math.round(Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) / 1024);
    } catch {
        return 0;
    }
}

/**
 * Kills them, and says what it killed.
 *
 * SIGTERM then SIGKILL, because the thing being killed is a build watcher that has already been
 * abandoned once: there is nothing for it to flush and nothing waiting on its exit code.
 */
export async function reap({ log = () => {} } = {}) {
    const found = strays();
    if (found.length === 0) {
        return [];
    }
    let freed = 0;
    for (const entry of found) {
        freed += megabytes(entry.pid);
        try {
            process.kill(entry.pid, "SIGTERM");
        } catch {
            // Already gone.
        }
    }
    await new Promise((done) => setTimeout(done, 500));
    for (const entry of found) {
        try {
            process.kill(entry.pid, "SIGKILL");
        } catch {
            // The SIGTERM was enough, which is the ordinary case.
        }
    }
    log(`reaped ${found.length} abandoned build watcher${found.length === 1 ? "" : "s"} (~${freed} MB)`);
    return found;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
    const found = strays();

    // Said first and always, because "nothing is stray" is not the same as "nothing is wrong", and
    // for a whole afternoon those two answers were indistinguishable.
    const held = footprint();
    const gigabytes = (held.megabytes / 1024).toFixed(1);
    process.stdout.write(
        `This checkout is holding ~${gigabytes} GB across ${held.processes} processes, ` +
            `${held.watchers} of them build watchers (~${(held.watcherMegabytes / 1024).toFixed(1)} GB).\n`
    );
    if (held.watcherMegabytes > 8 * 1024) {
        process.stdout.write(
            "That is most of a working machine. `npm run dev -- --plugins=<names>` or `--no-plugins` " +
                "starts fewer; an unwatched plugin is still served from its last build.\n"
        );
    }

    if (found.length === 0) {
        process.stdout.write("No abandoned build watchers. \n");
    } else if (process.argv.includes("--kill")) {
        await reap({ log: (line) => process.stdout.write(`${line}\n`) });
    } else {
        process.stdout.write(
            `${found.length} abandoned build watcher(s), holding ~${found.reduce((sum, entry) => sum + megabytes(entry.pid), 0)} MB:\n`
        );
        for (const entry of found) {
            process.stdout.write(`  ${entry.pid}  ${megabytes(entry.pid)} MB  ${entry.command.slice(0, 90)}\n`);
        }
        process.stdout.write("Run `npm run dev:doctor -- --kill` to end them.\n");
    }
}
