#!/usr/bin/env node
import { spawn } from "node:child_process";
import { reap } from "./strays.mjs";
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

const processes = [
    { name: "tsc", color: "[35m", command: "npm", args: ["run", "watch"] },
    { name: "server", color: "[36m", command: "npm", args: ["run", "dev:server"] },
    { name: "client", color: "[32m", command: "npm", args: ["run", "dev:client"] },
    // The plugins are served from a separate origin in development too, so the asset proxy and the
    // CSP are exercised here rather than only in production. Each plugin rebuilds on change.
    { name: "plugins", color: "[33m", command: "npm", args: ["run", "dev:plugins"] },
    // The render service (D13). Chromium is launched on the first job, not at startup, so an
    // instance nobody exports from costs a Node process and nothing else.
    { name: "render", color: "[35m", command: "npm", args: ["run", "dev:render"] },
    { name: "calendar", color: "[33m", command: "npm", args: ["run", "-w", "@note/plugin-calendar", "dev"] },
    { name: "directory", color: "[33m", command: "npm", args: ["run", "-w", "@note/plugin-directory", "dev"] },
    { name: "document", color: "[33m", command: "npm", args: ["run", "-w", "@note/plugin-document", "dev"] },
    { name: "drawing", color: "[33m", command: "npm", args: ["run", "-w", "@note/plugin-excalidraw", "dev"] },
    { name: "file", color: "[33m", command: "npm", args: ["run", "-w", "@note/plugin-file", "dev"] },
    { name: "hylimo", color: "[33m", command: "npm", args: ["run", "-w", "@note/plugin-hylimo", "dev"] },
    { name: "literature", color: "[33m", command: "npm", args: ["run", "-w", "@note/plugin-literature", "dev"] },
    { name: "probe", color: "[33m", command: "npm", args: ["run", "-w", "@note/plugin-probe", "dev"] },
    { name: "table", color: "[33m", command: "npm", args: ["run", "-w", "@note/plugin-table", "dev"] },
    { name: "mail", color: "[33m", command: "npm", args: ["run", "-w", "@note/plugin-mail", "dev"] },
    { name: "chat", color: "[33m", command: "npm", args: ["run", "-w", "@note/plugin-rocketchat", "dev"] },
    { name: "wiki", color: "[33m", command: "npm", args: ["run", "-w", "@note/plugin-mediawiki", "dev"] },
    { name: "workflow", color: "[33m", command: "npm", args: ["run", "-w", "@note/plugin-workflow", "dev"] },
    { name: "agent", color: "[33m", command: "npm", args: ["run", "-w", "@note/plugin-chat", "dev"] },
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

for (const { name, color, command, args, optional } of processes) {
    // Its own process group, so `shutdown` can signal the whole tree. A plugin's watcher is four
    // levels down — npm, then `plugin-dev.mjs`, then vite — and a SIGTERM to the npm at the top of
    // that reaches none of them (see `scripts/plugin-dev.mjs`, and `npm run dev:doctor`).
    const child = spawn(command, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"], shell: false, detached: true });
    child.stdout.on("data", (chunk) => prefix(name, color, chunk));
    child.stderr.on("data", (chunk) => prefix(name, color, chunk));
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
