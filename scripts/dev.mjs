#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { reap } from "./strays.mjs";
import { buildable } from "./builds.mjs";
import { fileURLToPath } from "node:url";

/**
 * Runs the whole development stack in one terminal: the TypeScript project-reference build in watch
 * mode (so `@note/protocol` is always compiled before the server and client pick it up), the Fastify
 * server, and Vite.
 *
 * Output is prefixed per process rather than interleaved anonymously, because the first question when
 * something breaks is always "which of the three said that".
 */
const root = fileURLToPath(new URL("..", import.meta.url));

/**
 * Which plugins are rebuilt when their sources change.
 *
 * **This used to be the stack's whole memory cost and is not any more.** Every bundle had a resident
 * `vite build --watch` — 0.4 GB for a small plugin, 1.7 GB for `hylimo`, 16 GB across the fifteen of
 * them on a 33 GB machine. Since 2026-09-01 `scripts/builds.mjs` runs a one-shot `vite build` when
 * something actually changes and lets it exit, so an idle stack holds none of that; the flag survives
 * because a change to `@note/ui` still queues every plugin, and somebody working on one plugin may
 * not want the other fourteen rebuilt behind them.
 *
 * **A plugin that is not selected still works.** `scripts/serve-plugins.mjs` reads each plugin's
 * `dist` per request and does not care what is watching it, so it is served exactly as it was last
 * built. What you lose is the rebuild: edit it and the origin goes on serving the previous build
 * until `npm run -w <pkg> build` and `npm run plugins:sync`.
 *
 *   npm run dev                          every plugin rebuilt on change
 *   npm run dev -- --plugins=document    just that one
 *   npm run dev -- --plugins=mail,wiki   several
 *   npm run dev -- --no-plugins          none; the shell is still built, because it is not optional
 *   npm run dev -- --warm=shell-build    a resident watcher for one target: ~1 GB, rebuilds twice as fast
 *   npm run dev -- --dry-run             say what would start, and start nothing
 *
 * Names are the labels in the log prefix, so `--plugins=document` is the thing that writes
 * `[document]`. An unknown name is refused rather than ignored, because a typo that silently builds
 * nothing is the same failure as `--no-plugins` and much harder to notice.
 */
function chosenPlugins(argv) {
    if (argv.includes("--no-plugins")) {
        return new Set();
    }
    const flag = argv.find((arg) => arg.startsWith("--plugins="));
    return flag ? new Set(flag.slice("--plugins=".length).split(",").filter(Boolean)) : undefined;
}

const chosen = chosenPlugins(process.argv.slice(2));

const processes = [
    { name: "tsc", color: "[35m", command: "npm", args: ["run", "watch"] },
    { name: "server", color: "[36m", command: "npm", args: ["run", "dev:server"] },
    // The client is **built and previewed**, never served by `vite dev` — see the comment on
    // `preview` in `packages/client/vite.config.ts`. What answers at `CLIENT_PORT` has to be the real
    // application, because the desktop app deletes any shell cache it took from a development server
    // and can therefore never go offline against one. The cost is a couple of seconds and a reload
    // per change instead of hot replacement, which is the trade the whole stack is making on purpose.
    /**
     * Every frontend bundle — the shell's and the plugins' — from one process (`scripts/builds.mjs`).
     *
     * It was fifteen resident `vite build --watch` processes holding 16 GB between them. It is now
     * inotify watches and a `vite build` spawned when something changes, which exits. `raw` because
     * this one already prefixes its own lines per bundle, so the log reads exactly as it did.
     */
    {
        name: "builds",
        color: "[36m",
        command: "node",
        args: [
            "scripts/builds.mjs",
            ...process.argv.slice(2).filter((arg) => /^--(plugins=|no-plugins|warm=)/.test(arg))
        ],
        raw: true
    },
    // Started only once there is something to serve. `vite preview` exits immediately on an empty
    // `dist`, and on a fresh clone that is every first `npm run dev`.
    {
        name: "client",
        color: "[32m",
        command: "npm",
        args: ["run", "dev:client"],
        waitFor: "packages/client/dist/index.html"
    },
    // The plugins are served from a separate origin in development too, so the asset proxy and the
    // CSP are exercised here rather than only in production. Each plugin rebuilds on change.
    { name: "plugins", color: "[33m", command: "npm", args: ["run", "dev:plugins"] },
    // The render service (D13). Chromium is launched on the first job, not at startup, so an
    // instance nobody exports from costs a Node process and nothing else.
    { name: "render", color: "[35m", command: "npm", args: ["run", "dev:render"] },

    // The two plugin *services* (D9). Each needs a service token, which an admin issues once
    // (`npm run plugin:token dev.note.mail`) and `.env` carries from then on. Optional because a
    // token nobody has issued yet is the normal state of a fresh checkout, and mail being
    // unconfigured is no reason for the editor to stop working.
    {
        name: "mail-svc",
        color: "[34m",
        command: "npm",
        args: ["run", "-w", "@note/plugin-mail", "service"],
        optional: true
    },
    {
        name: "chat-svc",
        color: "[34m",
        command: "npm",
        args: ["run", "-w", "@note/plugin-rocketchat", "service"],
        optional: true
    },
    {
        name: "wiki-svc",
        color: "[34m",
        command: "npm",
        args: ["run", "-w", "@note/plugin-mediawiki", "service"],
        optional: true
    },
    // The fourth service, and the only one that mirrors nothing: it answers "what is this DOI?" while
    // the user waits, because a browser plugin may not reach doi.org (D4).
    {
        name: "lit-svc",
        color: "[34m",
        command: "npm",
        args: ["run", "-w", "@note/plugin-literature", "service"],
        optional: true
    },
    // The three projection services (ADR 0036). None of them fetches anything or holds a connection:
    // each answers `container.toText` for a layout only its own plugin can read — an event's config,
    // a table's cells, the labels on a drawing. Without them those three types are a title to the
    // agent and to search, which is what they were before.
    {
        name: "cal-svc",
        color: "[34m",
        command: "npm",
        args: ["run", "-w", "@note/plugin-calendar", "service"],
        optional: true
    },
    {
        name: "table-svc",
        color: "[34m",
        command: "npm",
        args: ["run", "-w", "@note/plugin-table", "service"],
        optional: true
    },
    {
        name: "draw-svc",
        color: "[34m",
        command: "npm",
        args: ["run", "-w", "@note/plugin-excalidraw", "service"],
        optional: true
    },
    // The fourth of them, and the one whose absence is least visible: a diagram's text projection is
    // its SyncScript source, so without this the assistant and the search index see a title where
    // there is a program.
    {
        name: "hylimo-svc",
        color: "[34m",
        command: "npm",
        args: ["run", "-w", "@note/plugin-hylimo", "service"],
        optional: true
    }
];

const reset = "[0m";
const children = [];
let shuttingDown = false;

function prefix(name, color, chunk) {
    const text = chunk.toString();
    for (const line of text.split("\n")) {
        if (line.trim().length > 0) {
            process.stdout.write(`${color}[${name}]${reset} ${line}\n`);
        }
    }
}

// Anything the last run left behind, before adding fourteen more watchers to it. A stray is a build
// watcher of this checkout that no live supervisor owns; see `scripts/strays.mjs` for why it is not
// simply "its parent is init".
await reap({ log: (line) => process.stdout.write(`${"[36m"}[dev]${reset} ${line}\n`) });

/**
 * Waits for a file one of the other processes is going to write.
 *
 * Only the preview server needs this, and it needs it because `vite preview` does not wait: an empty
 * `dist` is an immediate exit, which the supervisor reads as a process dying and takes the whole
 * stack down with it. On a warm tree the file is already there and this returns on the first poll;
 * on a fresh clone it is the length of one client build.
 *
 * It gives up rather than waiting for ever, because a build that is never going to finish should
 * fail as a stack that did not start, not as one that is still starting.
 */
async function waitForFile(relative, name, color) {
    const path = join(root, relative);
    if (existsSync(path)) {
        return true;
    }
    process.stdout.write(`${color}[${name}]${reset} waiting for ${relative}\n`);
    for (let waited = 0; waited < 180_000; waited += 250) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        if (shuttingDown) {
            return false;
        }
        if (existsSync(path)) {
            return true;
        }
    }
    process.stdout.write(`${color}[${name}]${reset} gave up waiting for ${relative}\n`);
    shutdown(1);
    return false;
}

function start({ name, color, command, args, optional, raw }) {
    // Its own process group, so `shutdown` can signal the whole tree. A build is two levels down —
    // `builds.mjs`, then vite — and a SIGTERM to the top of that does not reach the bottom on its
    // own (see `scripts/builds.mjs`, and `npm run dev:doctor`).
    const child = spawn(command, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"], shell: false, detached: true });
    // `raw` is for a child that already labels its own lines — `builds.mjs` speaks for fifteen
    // bundles, and wrapping every one of them in a second `[builds]` would say less, not more.
    const write = raw ? (chunk) => process.stdout.write(chunk) : (chunk) => prefix(name, color, chunk);
    child.stdout.on("data", write);
    child.stderr.on("data", write);
    child.on("exit", (code) => {
        if (optional && !shuttingDown) {
            // A service that is not configured yet must not stop everything else: the rest of the
            // stack is perfectly usable without it, and the message it printed says what to do.
            process.stdout.write(`${color}[${name}]${reset} exited with code ${code}; continuing without it\n`);
            return;
        }
        if (!shuttingDown) {
            // One process dying leaves a half-broken stack that looks like a code bug. Take the
            // whole thing down instead, loudly.
            process.stdout.write(`${color}[${name}]${reset} exited with code ${code}; stopping everything\n`);
            shutdown(code ?? 1);
        }
    });
    children.push(child);
}

if (chosen) {
    const unknown = [...chosen].filter((name) => !buildable.includes(name));
    if (unknown.length > 0) {
        process.stderr.write(
            `${"\u001b[36m"}[dev]${reset} no such plugin: ${unknown.join(", ")}\n` +
                `${"\u001b[36m"}[dev]${reset} the plugins are: ${buildable.join(", ")}\n`
        );
        process.exit(1);
    }
}

/*
 * Said at startup, because the cost of this stack was invisible until somebody watched `htop` — and
 * `dev:doctor` correctly reported nothing, since none of the watchers were stray. They were all
 * doing exactly what they were told. The number is much smaller now and is still worth saying: it is
 * the one line that tells you a plugin you are about to edit is not being rebuilt.
 */
const watching = chosen ? [...chosen] : buildable;
process.stdout.write(
    `${"\u001b[36m"}[dev]${reset} ${watching.length} of ${buildable.length} plugins rebuilt on change` +
        `${watching.length === buildable.length ? "" : ` (${watching.join(", ") || "none"})`}\n`
);

/*
 * **Nothing started.** Two sessions share this checkout often enough that "let me just try it" costs
 * somebody else their ports, their `dist/` and their afternoon — so the way to check what a set of
 * flags selects is to ask, rather than to find out.
 */
if (process.argv.includes("--dry-run")) {
    for (const spec of processes) {
        process.stdout.write(`  start  ${spec.name}\n`);
    }
    for (const label of buildable) {
        process.stdout.write(`  ${chosen && !chosen.has(label) ? "skip " : "build"}  ${label}\n`);
    }
    process.exit(0);
}

for (const spec of processes) {
    if (spec.waitFor) {
        // Not awaited: everything else starts now, and this one joins when its input exists.
        void waitForFile(spec.waitFor, spec.name, spec.color).then((ready) => {
            if (ready && !shuttingDown) {
                start(spec);
            }
        });
        continue;
    }
    start(spec);
}

/** Signals a child's whole group, falling back to the process alone if it has already lost one. */
function signal(child, sig) {
    if (!child?.pid) {
        return;
    }
    try {
        process.kill(-child.pid, sig);
    } catch {
        try {
            child.kill(sig);
        } catch {
            // Already gone.
        }
    }
}

/**
 * SIGTERM the groups, then SIGKILL whatever is still there.
 *
 * It used to be one SIGTERM to each direct child and a 500 ms wait, which killed the npm wrappers and
 * left every plugin's `vite build --watch` running — a gigabyte apiece, until the machine was
 * rebooted. Two seconds is long enough for a server to close its sockets and short enough that
 * nobody waits for it; a build watcher that has not gone by then has nothing worth waiting for.
 */
function shutdown(code) {
    if (shuttingDown) {
        return;
    }
    shuttingDown = true;
    for (const child of children) {
        signal(child, "SIGTERM");
    }
    setTimeout(() => {
        for (const child of children) {
            signal(child, "SIGKILL");
        }
        process.exit(code);
    }, 2000).unref();
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
