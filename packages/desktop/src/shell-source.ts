import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, normalize, sep } from "node:path";
import type { ServerResponse } from "node:http";
import type { Logger } from "./logger.js";
import type { Session } from "./session.js";

/**
 * Where the shell comes from.
 *
 * The installer carries a build of `@note/client`, and that build is the **floor**, not the ceiling:
 * the app prefers the shell the configured server is serving, and caches it. Upgrading the server
 * therefore upgrades every desktop client, the same way it already upgrades every browser — which is
 * the whole reason there is no auto-updater for the native part.
 *
 * The policy is the one `packages/client/public/sw.js` already describes, moved into the main process
 * and made durable:
 *
 * - `index.html` is **network-first** with a short timeout, then the cache, then the bundled copy. A
 *   deploy is picked up on the next launch and a server that is down is not a blank window.
 * - Everything under `/assets/` is **cache-first, for ever**, because Vite content-hashes every file
 *   it emits. A name that is in the cache cannot have changed.
 * - Anything else is fetched and cached on first use.
 *
 * ### The contract, and why a shell can be refused
 *
 * The preload exposes an API — window controls, the offline settings, the outbox — and a shell from a
 * newer server may want more of it than this installer has. So the client build declares the minimum
 * native contract it needs, in `native-contract.json` beside `index.html`, and a shell that needs more
 * than {@link nativeContract} is **not loaded**: the app falls back to its bundled build and says a
 * new installer is available. Without that, upgrading the server would brick every desktop client
 * nobody had reinstalled — which is exactly the failure that makes people stop upgrading servers.
 */

/**
 * What this build of the desktop app offers a shell.
 *
 * Raise it when the preload gains something a shell may rely on. Never lower it, and never reuse a
 * number: a client build compares against it with `<=`.
 */
export const nativeContract = 2;

/** Bytes and the type they should be served as. */
interface Answer {
    bytes: Buffer;
    type: string;
}

/** Where the cache remembers what each file was served as. */
const typeIndexName = ".note-types.json";

export interface ShellSourceOptions {
    /** Where the installer's copy of the shell lives. Read-only, and always present. */
    bundled: string;
    /** Where fetched copies are kept, one directory per server. */
    cacheRoot: string;
    session: Session;
    log: Logger;
}

export class ShellSource {
    /** Set when the server's shell asked for more than this installer offers. */
    private refused: { needs: number } | undefined;
    private readonly typeIndex = new Map<string, Record<string, string>>();
    private checked = false;

    constructor(private readonly options: ShellSourceOptions) {}

    /** Whether the app is running its bundled shell because the server's wanted a newer installer. */
    get outdated(): { needs: number; have: number } | undefined {
        return this.refused ? { needs: this.refused.needs, have: nativeContract } : undefined;
    }

    /**
     * Asks the server what it is serving, once per launch, before the window opens.
     *
     * Failing is normal — this is an application that is expected to run with no network — and the
     * only consequence is that the cached or bundled shell is used.
     */
    async refresh(): Promise<void> {
        this.checked = true;
        const server = this.options.session.serverUrl();
        if (!server) {
            return;
        }
        try {
            const contract = await this.fetchText(new URL("/native-contract.json", server), 4000);
            const needs = contract ? (JSON.parse(contract) as { contract?: number }).contract : 0;
            if (typeof needs === "number" && needs > nativeContract) {
                this.refused = { needs };
                this.options.log.warn(
                    { needs, have: nativeContract },
                    "the server's shell needs a newer desktop app; using the bundled one"
                );
                return;
            }
            this.refused = undefined;

            const html = await this.fetchText(new URL("/index.html", server), 4000);
            if (html) {
                this.write("/index.html", Buffer.from(html, "utf8"), "text/html; charset=utf-8");
                this.options.log.info("refreshed the shell from the server");
            }
        } catch (error) {
            this.options.log.info({ err: error }, "could not reach the server for the shell; using what is here");
        }
    }

    /**
     * Answers one request for a shell file: the cache, then the server, then the installer's copy.
     *
     * **The content type is the one the server sent**, not one guessed from the extension. Guessing
     * works for a built shell, where everything is a hashed file under `/assets/`, and falls apart
     * against a development server: `/@vite/client` has no extension and `/src/main.ts` has the wrong
     * one, and a module served as `text/html` or `application/octet-stream` is a module the browser
     * refuses. Only the bundled copy, which nobody sent, is typed by its name.
     *
     * The single-page fallback happens **after** the network has been asked, not before. A deep link
     * is answered by any real server with the shell already; the fallback is what makes one work with
     * no server there at all.
     */
    async serve(pathname: string, response: ServerResponse): Promise<void> {
        const wanted = this.resolve(pathname);
        const found =
            (await this.fromCache(wanted)) ??
            (await this.fromServer(wanted)) ??
            this.fromBundle(wanted) ??
            // Nothing by that name, offline: if it could be a client route, it is one.
            (extname(wanted) === "" ? await this.index() : undefined);

        if (!found) {
            response.writeHead(404, { "content-type": "text/plain" });
            response.end("Not found");
            return;
        }
        response.writeHead(200, {
            "content-type": found.type,
            // The shell's own CSP is a `<meta>` the build injects (`packages/client/csp.ts`). What a
            // meta policy cannot carry is `frame-ancestors`, which is why it is a header here — the
            // same division of labour the production nginx image has.
            "content-security-policy": "frame-ancestors 'none';",
            "x-content-type-options": "nosniff",
            "cache-control": wanted.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-store"
        });
        response.end(found.bytes);
    }

    /** The shell itself, for a path that named no file and no server answered. */
    private async index(): Promise<Answer | undefined> {
        return (await this.fromCache("/index.html")) ?? this.fromBundle("/index.html");
    }

    // --- internals --------------------------------------------------------------------------------

    /**
     * The path to ask for, keeping the query and refusing anything that climbs out of the cache.
     *
     * **The query is part of the request**, not decoration. A development server answers
     * `styles.css?inline` with a JavaScript module and `styles.css` with a stylesheet, so dropping it
     * fetched the wrong thing and then cached the wrong thing under the right name. A built shell has
     * no query on anything — Vite puts the hash in the file name — so keeping it costs production
     * nothing and is what makes the app usable against a dev server at all.
     */
    private resolve(pathname: string): string {
        const [path = "/", query] = pathname.split("?");
        const clean = normalize(path);
        if (clean === "/" || clean === "" || clean.includes("..")) {
            return "/index.html";
        }
        return query === undefined ? clean : `${clean}?${query}`;
    }

    /**
     * Where a request is cached, or nothing when it must not be.
     *
     * A request with a query is fetched every time. Its answer depends on something that is not its
     * name, so a file named after the path alone would be a cache that lies — and in a built shell
     * there are no such requests, so nothing is lost by not trying to be clever about it.
     */
    private cachePath(wanted: string): string | undefined {
        return wanted.includes("?") ? undefined : wanted;
    }

    private cacheDir(): string | undefined {
        const server = this.options.session.serverUrl();
        if (!server) {
            return undefined;
        }
        // Keyed by server, so switching servers — or having two accounts on two instances — never
        // mixes one deployment's assets into another's.
        const key = createHash("sha256").update(server).digest("hex").slice(0, 16);
        return join(this.options.cacheRoot, key);
    }

    private async fromCache(pathname: string): Promise<Answer | undefined> {
        if (this.refused) {
            return undefined;
        }
        const dir = this.cacheDir();
        const key = this.cachePath(pathname);
        if (!dir || !key) {
            return undefined;
        }
        const file = join(dir, key.replaceAll("/", sep));
        if (!existsSync(file)) {
            return undefined;
        }
        return { bytes: readFileSync(file), type: this.types(dir)[key] ?? contentType(key) };
    }

    private async fromServer(pathname: string): Promise<Answer | undefined> {
        if (this.refused) {
            return undefined;
        }
        const server = this.options.session.serverUrl();
        if (!server) {
            return undefined;
        }
        try {
            const response = await fetch(new URL(pathname, server), { signal: AbortSignal.timeout(10_000) });
            if (!response.ok) {
                return undefined;
            }
            const bytes = Buffer.from(await response.arrayBuffer());
            const type = response.headers.get("content-type") ?? contentType(pathname);
            this.write(pathname, bytes, type);
            return { bytes, type };
        } catch {
            return undefined;
        }
    }

    private fromBundle(pathname: string): Answer | undefined {
        const key = this.cachePath(pathname);
        if (!key) {
            return undefined;
        }
        const file = join(this.options.bundled, key.replaceAll("/", sep));
        // Nobody sent this one, so its name is all there is to go on — which is safe, because the
        // installer's copy is a built shell and a built shell has an extension on everything.
        return existsSync(file) ? { bytes: readFileSync(file), type: contentType(key) } : undefined;
    }

    private write(pathname: string, bytes: Buffer, type: string): void {
        const dir = this.cacheDir();
        const key = this.cachePath(pathname);
        if (!dir || !key) {
            return;
        }
        const file = join(dir, key.replaceAll("/", sep));
        try {
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, bytes);
            const known = this.types(dir);
            if (known[key] !== type) {
                known[key] = type;
                writeFileSync(join(dir, typeIndexName), JSON.stringify(known));
            }
        } catch (error) {
            this.options.log.warn({ err: error, pathname }, "could not cache a shell file");
        }
    }

    /**
     * Path to content type, for the cache.
     *
     * A file on disk has lost the header it arrived with, and the header is the only thing that knows
     * what `/@vite/client` is. Kept as one small index beside the files rather than as a sidecar each,
     * and read through a per-instance memo because it is consulted once per request.
     */
    private types(dir: string): Record<string, string> {
        const cached = this.typeIndex.get(dir);
        if (cached) {
            return cached;
        }
        let parsed: Record<string, string>;
        try {
            parsed = JSON.parse(readFileSync(join(dir, typeIndexName), "utf8")) as Record<string, string>;
        } catch {
            parsed = {};
        }
        this.typeIndex.set(dir, parsed);
        return parsed;
    }

    private async fetchText(url: URL, timeoutMs: number): Promise<string | undefined> {
        const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
        return response.ok ? response.text() : undefined;
    }

    /** Whether {@link refresh} has run. The window waits for it so the first paint is the right shell. */
    get ready(): boolean {
        return this.checked;
    }
}

const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".wasm": "application/wasm",
    ".map": "application/json; charset=utf-8"
};

function contentType(pathname: string): string {
    return types[extname(pathname).toLowerCase()] ?? "application/octet-stream";
}
