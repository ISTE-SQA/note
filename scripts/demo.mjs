#!/usr/bin/env node
/**
 * One command from a fresh clone to a running instance with sample data:
 *
 * ```
 * npm install && npm run demo
 * ```
 *
 * It needs Docker and Node and nothing else: no mail server, RocketChat, MediaWiki or language model.
 * The assistant answers from the built-in mock (`LLM_PROVIDER=mock`), and the plugins that mirror an
 * external system stay empty until one is connected.
 *
 * Every step is safe to repeat. Without a `.env` it copies `.env.example` and generates the admin's
 * password into it. It then starts PostgreSQL, Redis and the object store, builds, migrates, creates
 * the admin account and starts `npm run dev`. Once the shell and the plugin origin answer, it installs
 * every first-party plugin (`plugins:sync`), issues a token for each plugin service that needs no
 * external system and has none in `.env` yet (restarting the stack once, because a service reads its
 * token at start), and fills the admin account (`seed:demo`). The stack keeps running in the
 * foreground until Ctrl-C.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { pluginServices, serviceUrl } from "./lib/plugin-services.mjs";

const ENV_FILE = ".env";

/**
 * The plugin services that need nothing outside the instance: the four text projections (ADR 0036),
 * without which search and the assistant see only the title of a table, an event, a drawing or a
 * diagram, and the literature lookup. The mirrors' services (mail, RocketChat, MediaWiki) are left
 * alone, since there is nothing for them to mirror.
 */
const SERVICES = [
    ["dev.note.table", "TABLE_SERVICE_TOKEN"],
    ["dev.note.calendar", "CALENDAR_SERVICE_TOKEN"],
    ["dev.note.excalidraw", "DRAWING_SERVICE_TOKEN"],
    ["dev.note.hylimo", "HYLIMO_SERVICE_TOKEN"],
    ["dev.note.literature", "LITERATURE_SERVICE_TOKEN"]
];

/** The running `npm run dev`, and whether it is being stopped on purpose (a restart, not a failure). */
const stack = { dev: undefined, stopping: false };

/** Reads `.env` as `KEY=VALUE` lines; comments and blank lines are skipped, quotes are not stripped. */
function readEnv() {
    const values = {};
    for (const line of readFileSync(ENV_FILE, "utf8").split("\n")) {
        const match = /^\s*([A-Z0-9_]+)=(.*)$/.exec(line);
        if (match) {
            values[match[1]] = match[2].trim();
        }
    }
    return values;
}

/** Sets `name` in `.env`: replaces its line, or appends one when there is none. */
function writeEnv(name, value) {
    const text = readFileSync(ENV_FILE, "utf8");
    const line = new RegExp(`^${name}=.*$`, "m");
    writeFileSync(
        ENV_FILE,
        line.test(text) ? text.replace(line, `${name}=${value}`) : `${text.trimEnd()}\n${name}=${value}\n`
    );
}

/**
 * Makes sure `.env` exists and names an admin password, which the seeders sign in with. A new `.env`
 * gets a generated one; an existing `.env` without one is left to its owner, with a message.
 */
function prepareEnv() {
    if (!existsSync(ENV_FILE)) {
        copyFileSync(".env.example", ENV_FILE);
        writeEnv("SEED_ADMIN_PASSWORD", randomBytes(12).toString("base64url"));
        console.log("demo: wrote .env from .env.example, with a generated admin password");
    }
    const env = readEnv();
    if (!env.SEED_ADMIN_PASSWORD) {
        console.error("demo: set SEED_ADMIN_PASSWORD in .env; the sample data is written as that account");
        process.exit(1);
    }
    return env;
}

/** Stops the stack, if it runs, and exits with `code`. */
function fail(message, code = 1) {
    console.error(`demo: ${message}`);
    stopDev();
    process.exit(code);
}

/** Runs one command to completion with the terminal attached, and stops the demo if it fails. */
function run(command, args, extraEnv = {}) {
    console.log(`demo: ${command} ${args.join(" ")}`);
    const result = spawnSync(command, args, { stdio: "inherit", env: { ...process.env, ...extraEnv } });
    if (result.status !== 0) {
        fail(`\`${command} ${args.join(" ")}\` failed`, result.status ?? 1);
    }
}

/** Resolves once `url` answers 2xx (or, with `up` false, once it does not answer at all); polls every second. */
async function waitFor(url, seconds, up = true) {
    for (let i = 0; i < seconds; i++) {
        const answered = await fetch(url).then(
            (response) => response.ok,
            () => false
        );
        if (answered === up) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    fail(`${url} did not ${up ? "answer" : "stop answering"} within ${seconds} s`);
}

/**
 * Starts `npm run dev` in a process group of its own, so that stopping it stops every process it
 * started, and resolves once the API and the plugin origin answer. An exit nobody asked for ends the
 * demo with it.
 */
async function startDev(urls) {
    console.log("demo: npm run dev");
    stack.stopping = false;
    stack.dev = spawn("npm", ["run", "dev"], { stdio: "inherit", detached: true });
    stack.dev.on("exit", (code) => {
        if (!stack.stopping) {
            process.exit(code ?? 0);
        }
    });
    await waitFor(`${urls.shell}/api/health/ready`, 300);
    await waitFor(`${urls.plugins}/directory/plugin.json`, 300);
    // A plugin with a service is installed from that service (ADR 0233), which serves its bundle with
    // or without a token, so `plugins:sync` has to wait for each of them too.
    for (const name of Object.keys(pluginServices)) {
        await waitFor(`${serviceUrl(name, readEnv())}/plugin.json`, 300);
    }
}

/** Signals the stack's process group, if it runs; `stack.stopping` keeps its exit from ending the demo. */
function stopDev(signal = "SIGINT") {
    if (stack.dev?.exitCode === null) {
        stack.stopping = true;
        process.kill(-stack.dev.pid, signal);
    }
}

/**
 * Issues a token for each of {@link SERVICES} that `.env` has none for and writes it there. Answers
 * how many were issued. The tokens are never printed.
 */
function issueServiceTokens() {
    const env = readEnv();
    let issued = 0;
    for (const [pluginId, variable] of SERVICES.filter(([, variable]) => !env[variable])) {
        console.log(`demo: npm run plugin:token ${pluginId}`);
        const result = spawnSync("npm", ["run", "--silent", "plugin:token", pluginId], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "inherit"]
        });
        const token = /^NOTE_SERVICE_TOKEN=(\S+)$/m.exec(result.stdout ?? "")?.[1];
        if (result.status !== 0 || !token) {
            fail(`could not issue a token for ${pluginId}`);
        }
        writeEnv(variable, token);
        issued++;
    }
    return issued;
}

const env = prepareEnv();
const urls = {
    shell: `http://127.0.0.1:${env.CLIENT_PORT || 4242}`,
    api: `http://127.0.0.1:${env.PORT || 8080}`,
    plugins: `http://127.0.0.1:${env.PLUGIN_ORIGIN_PORT || 4310}`
};
for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
        stopDev(signal);
        process.exit(130);
    });
}

run("docker", ["compose", "-f", "infra/docker-compose.yaml", "up", "-d", "--wait", "postgres", "redis", "rustfs"]);
run("npm", ["run", "build"]);
run("npm", ["run", "db:migrate"]);
run("npm", ["run", "seed:admin"]);
await startDev(urls);
run("npm", ["run", "plugins:sync"]);
if (issueServiceTokens() > 0) {
    console.log("demo: restarting the stack, so that the plugin services read their tokens");
    stopDev();
    await new Promise((resolve) => stack.dev.once("exit", resolve));
    for (const url of [urls.shell, `${urls.api}/api/health`, `${urls.plugins}/directory/plugin.json`]) {
        await waitFor(url, 60, false);
    }
    await startDev(urls);
}
run("npm", ["run", "seed:demo"], {
    SEED_NOTE_URL: urls.shell,
    SEED_NOTE_EMAIL: env.SEED_ADMIN_EMAIL || "admin@note.local",
    SEED_NOTE_PASSWORD: env.SEED_ADMIN_PASSWORD
});
console.log(
    `\ndemo: ready. Open ${env.PUBLIC_ORIGIN || "http://localhost:4242"} and sign in as ` +
        `${env.SEED_ADMIN_EMAIL || "admin@note.local"} with SEED_ADMIN_PASSWORD from .env. Ctrl-C stops the stack.\n`
);
