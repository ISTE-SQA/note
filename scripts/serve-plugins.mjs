#!/usr/bin/env node
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Serves the built first-party plugins on their own origin, so development exercises the same path
 * production does: the platform fetches `<url>/plugin.json` and proxies the assets. A plugin served
 * from the platform's own origin would quietly hide every mistake the proxy exists to prevent.
 *
 * `packages/plugins/<name>/dist` is served at `/<name>/`. Nothing else is reachable.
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
        const names = plugins.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ plugins: names }, null, 2));
        return;
    }

    const [name, ...rest] = segments;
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

server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`plugin origin listening on http://127.0.0.1:${port}\n`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
        server.close(() => process.exit(0));
    });
}
