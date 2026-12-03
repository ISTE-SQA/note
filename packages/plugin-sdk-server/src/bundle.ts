import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * A plugin service serves its own frontend bundle (ADR 0233).
 *
 * The platform installs a plugin from a URL by reading `<url>/plugin.json`, and fills its copy of the
 * bundle from the same URL. For a plugin with a backend that URL is the backend, so this answers
 * `GET /plugin.json` and every file under the plugin's `dist/`, beside `/rpc` and `/health`.
 *
 * Unauthenticated on purpose, like the platform's own asset proxy: a bundle is public code with no user
 * data in it, and the platform reads it before it holds any credential for this service. Only the
 * platform reaches this port; the browser gets the files from the platform.
 */

const contentTypes: Record<string, string> = {
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".wasm": "application/wasm",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".webp": "image/webp",
    ".woff2": "font/woff2"
};

/**
 * The `dist/` directory of the plugin whose service module is at `moduleUrl`.
 *
 * Pass `import.meta.url` from `service/main.ts`. It resolves the same in development, where `tsx`
 * runs `service/main.ts`, and in the image, where `lib/service.js` runs: both sit one level below the
 * plugin's directory, beside `dist/`.
 */
export function bundleBeside(moduleUrl: string): string {
    return fileURLToPath(new URL("../dist", moduleUrl));
}

/**
 * Serves one file of the bundle in `dir`, if the request is a `GET` or `HEAD` for one. Answers `false`
 * — and writes nothing — for anything else, so the caller can go on to its own routes.
 */
export async function answerBundle(request: IncomingMessage, response: ServerResponse, dir: string): Promise<boolean> {
    if (request.method !== "GET" && request.method !== "HEAD") {
        return false;
    }
    const file = resolveInBundle(dir, request.url ?? "/");
    if (!file || !(await isFile(file))) {
        return false;
    }
    const type = contentTypes[extname(file)];
    if (!type) {
        return false;
    }
    response.writeHead(200, {
        "content-type": type,
        "content-length": (await stat(file)).size,
        // A manifest is re-read on every sweep; a cached one would hide a rebuild.
        "cache-control": file.endsWith(`${sep}plugin.json`) ? "no-cache" : "public, max-age=31536000, immutable"
    });
    if (request.method === "HEAD") {
        response.end();
        return true;
    }
    createReadStream(file).pipe(response);
    return true;
}

/** The file a request path names inside `dir`, or undefined when it would leave it. */
function resolveInBundle(dir: string, url: string): string | undefined {
    let path: string;
    try {
        path = decodeURIComponent(new URL(url, "http://bundle").pathname);
    } catch {
        return undefined;
    }
    if (path.includes("\0")) {
        return undefined;
    }
    const root = resolve(dir);
    const file = resolve(join(root, normalize(path)));
    return file.startsWith(`${root}${sep}`) ? file : undefined;
}

async function isFile(path: string): Promise<boolean> {
    try {
        return (await stat(path)).isFile();
    } catch {
        return false;
    }
}
