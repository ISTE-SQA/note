#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pluginServices, serviceUrl } from "./lib/plugin-services.mjs";

/**
 * Serves the built plugins that have no service of their own, on an origin that is not the
 * platform's, so development exercises the same path production does: the platform fetches
 * `<url>/plugin.json` and proxies the assets. A plugin served from the platform's own origin would
 * quietly hide every mistake the proxy exists to prevent.
 *
 * `packages/plugins/<name>/dist` is served at `/<name>/`. A plugin with a `service/` directory is not:
 * its service serves its bundle (ADR 0233), as it does in production, and serving it here too would
 * be a second address to install it from. Nothing else is reachable.
 *
 * `--with-services` also starts every built plugin service (`lib/service.js`, `npm run build:services`)
 * and listens only once each serves its `plugin.json` — every plugin served the way a deployment
 * serves it, for CI and the end-to-end suite, which run no `npm run dev`. Started without a token, a
 * service serves its bundle and refuses every call, which is all an install needs.
 */

const root = resolve(fileURLToPath(new URL("../packages/plugins", import.meta.url)));
const port = Number(process.env.PLUGIN_ORIGIN_PORT ?? 4310);

const contentTypes = {
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".wasm": "application/wasm",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".woff2": "font/woff2"
};

const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
        response.writeHead(500).end("plugin origin failed");
    });
});

async function handle(request, response) {
    const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
    // `normalize` collapses `..` before the prefix check, so a traversal cannot escape the dist
    // directory even though the platform's proxy already refuses to ask for one.
    const relative = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
    const segments = relative.split("/").filter(Boolean);

    if (segments.length === 0) {
        const plugins = await readdir(root, { withFileTypes: true });
        const names = plugins
            .filter((entry) => entry.isDirectory() && !hasService(entry.name))
            .map((entry) => entry.name);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ plugins: names }, null, 2));
        return;
    }

    const [name, ...rest] = segments;
    if (hasService(name)) {
        response.writeHead(404).end(`${name} is served by its own service`);
        return;
    }
    const file = resolve(join(root, name, "dist", ...rest));
    if (!file.startsWith(join(root, name, "dist"))) {
        response.writeHead(403).end("forbidden");
        return;
    }

    let info;
    try {
        info = await stat(file);
    } catch {
        response.writeHead(404).end("not found");
        return;
    }
    if (!info.isFile()) {
        response.writeHead(404).end("not found");
        return;
    }

    response.writeHead(200, {
        "content-type": contentTypes[extname(file)] ?? "application/octet-stream",
        "content-length": info.size,
        etag: `"${info.size.toString(16)}-${info.mtimeMs.toString(16)}"`
    });
    createReadStream(file).pipe(response);
}

/** Whether a plugin has a backend service, which serves its bundle instead of this origin. */
function hasService(name) {
    return Object.hasOwn(pluginServices, name);
}

/** The services `--with-services` started, stopped with this process. */
const services = [];

/** Starts every built plugin service and resolves once each answers for its `plugin.json`. */
async function startServices() {
    for (const name of Object.keys(pluginServices)) {
        const child = spawn("node", ["--enable-source-maps", join(root, name, "lib", "service.js")], {
            stdio: ["ignore", "inherit", "inherit"]
        });
        child.on("exit", (code) => process.stdout.write(`plugin service ${name} exited with ${code}\n`));
        services.push(child);
    }
    for (const name of Object.keys(pluginServices)) {
        const url = `${serviceUrl(name)}/plugin.json`;
        for (
            let tries = 0;
            !(await fetch(url).then(
                (r) => r.ok,
                () => false
            ));
            tries += 1
        ) {
            if (tries > 120) {
                throw new Error(`the ${name} service never served ${url}`);
            }
            await new Promise((resolve) => setTimeout(resolve, 500));
        }
    }
}

if (process.argv.includes("--with-services")) {
    await startServices();
}

server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`plugin origin listening on http://127.0.0.1:${port}\n`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
        for (const child of services) {
            child.kill(signal);
        }
        server.close(() => process.exit(0));
    });
}
