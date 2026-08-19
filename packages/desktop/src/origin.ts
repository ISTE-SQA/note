import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import { Readable } from "node:stream";
import { randomBytes } from "node:crypto";
import { URL } from "node:url";
import type { Logger } from "./logger.js";
import type { Session } from "./session.js";
import type { ShellSource } from "./shell-source.js";
import { setupHtml, setupPolicy, setupScript } from "./setup-page.js";

/**
 * The desktop app's own origin (ADR 0039).
 *
 * The window does not load the remote server and does not load a file. It loads **this**: an HTTP
 * server on the loopback interface that serves the shell and answers `/api` by proxying to whichever
 * Note server the user configured.
 *
 * Everything about the design follows from one thing: the shell must go on believing it is a page on
 * a server, because that belief is what the rest of the product is built on.
 *
 * - `connect-src 'self'` (D4) stays literally true, so plugin isolation in the desktop app is the
 *   same claim it is in a browser, verified by the same CSP.
 * - Blobs and plugin assets are already same-origin (ADR 0007), so they come through here too and
 *   there is exactly one place to add a cache.
 * - **The refresh cookie never reaches the renderer.** It is stripped from responses on the way in
 *   and injected on the way out, which is what lets the main process hold the session — and a
 *   background resync run with no window open — without a `Secure` cookie on a plain-HTTP origin.
 * - Offline, later, is this server answering out of the local store instead of the network. No view
 *   in the client has to know.
 *
 * ### Why not a custom protocol
 *
 * `note://` would be tidier, and the sync channel is a WebSocket: `ws:` does not exist over a custom
 * scheme, and a client that cannot open a socket is a client that cannot sync. A loopback HTTP origin
 * is the only shape that keeps the socket, the cookies and the CSP all working at once.
 *
 * ### Who else can talk to it
 *
 * Anything running as this user, in principle. So the port is random, the interface is `127.0.0.1`,
 * and every request must carry a per-launch secret — as a header the preload adds, or as the one
 * cookie this origin sets for itself. A page in somebody's browser that guesses the port gets 403
 * before the proxy has looked at the path.
 */

export interface OriginOptions {
    session: Session;
    shell: ShellSource;
    log: Logger;
}

export interface RunningOrigin {
    /** What the window loads. Includes the launch secret as a query parameter on the first load. */
    readonly url: string;
    readonly port: number;
    /** The secret the preload script replays as a header on every request the page makes. */
    readonly secret: string;
    close(): Promise<void>;
}

/** The header the preload adds, and the cookie this origin sets so plain navigations carry it too. */
export const launchHeader = "x-note-desktop";
export const launchCookie = "note_desktop";

export class LocalOrigin {
    private server: Server | undefined;
    private readonly secret = randomBytes(24).toString("base64url");

    constructor(private readonly options: OriginOptions) {}

    async start(): Promise<RunningOrigin> {
        const server = createServer((request, response) => {
            void this.handle(request, response).catch((error: unknown) => {
                this.options.log.error({ err: error, url: request.url }, "request failed");
                if (!response.headersSent) {
                    response.writeHead(502, { "content-type": "text/plain" });
                }
                response.end("The desktop app could not answer that request.");
            });
        });
        server.on("upgrade", (request, socket, head) => {
            this.upgrade(request, socket as Socket, head).catch((error: unknown) => {
                this.options.log.error({ err: error }, "socket upgrade failed");
                socket.destroy();
            });
        });

        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
        });
        this.server = server;
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        this.options.log.info({ port }, "local origin listening");

        return {
            url: `http://127.0.0.1:${port}/?__note_desktop=${encodeURIComponent(this.secret)}`,
            port,
            secret: this.secret,
            close: () =>
                new Promise<void>((resolve) => {
                    server.close(() => resolve());
                })
        };
    }

    async stop(): Promise<void> {
        const server = this.server;
        this.server = undefined;
        if (server) {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    }

    // --- requests ---------------------------------------------------------------------------------

    private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");

        if (!this.authorise(request, response, url)) {
            response.writeHead(403, { "content-type": "text/plain" });
            response.end("Not for you.");
            return;
        }

        if (url.pathname.startsWith("/api/")) {
            await this.proxy(request, response, url);
            return;
        }
        // The first-run page. Two paths, under a prefix nothing in the shell uses, so that asking
        // "which server?" needs no second window, no `file://` and no second preload.
        if (url.pathname === "/__setup") {
            response.writeHead(200, {
                "content-type": "text/html; charset=utf-8",
                "content-security-policy": setupPolicy
            });
            response.end(setupHtml);
            return;
        }
        if (url.pathname === "/__setup.js") {
            response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
            response.end(setupScript);
            return;
        }
        // Path **and query**: a development server answers `styles.css?inline` with a JavaScript
        // module and `styles.css` with a stylesheet, and the shell imports the first of those.
        await this.options.shell.serve(url.pathname + url.search, response);
    }

    /**
     * The launch secret, checked once per request.
     *
     * A navigation carries it as a query parameter the first time and as a cookie afterwards, because
     * an `<img>` or a lazily imported chunk cannot add a header. Everything the shell fetches carries
     * the header as well, added by the preload — belt and braces, and the header is what a future
     * stricter mode would rely on alone.
     */
    private authorise(request: IncomingMessage, response: ServerResponse, url: URL): boolean {
        if (request.headers[launchHeader] === this.secret) {
            return true;
        }
        if (url.searchParams.get("__note_desktop") === this.secret) {
            // First navigation: hand the page a cookie so its subresources are let through too.
            response.setHeader(
                "set-cookie",
                `${launchCookie}=${this.secret}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`
            );
            return true;
        }
        const cookies = request.headers.cookie ?? "";
        return cookies.split(";").some((part) => part.trim() === `${launchCookie}=${this.secret}`);
    }

    /**
     * `/api/*`, forwarded to the configured server.
     *
     * The body is streamed rather than buffered: an attachment is a `PUT` of arbitrary size through
     * this process (ADR 0007 put every byte through the platform, and the desktop app adds one more
     * hop), and buffering one would mean holding a 200 MB file in memory to hand it straight on.
     */
    private async proxy(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
        const remote = this.options.session.serverUrl();
        if (!remote) {
            response.writeHead(503, { "content-type": "application/json" });
            response.end(JSON.stringify({ code: "not_configured", message: "No server is configured yet." }));
            return;
        }

        const target = new URL(url.pathname + url.search, remote);
        const headers = new Headers();
        for (const [name, value] of Object.entries(request.headers)) {
            if (value === undefined || hopByHop.has(name) || name === "cookie" || name === "host") {
                continue;
            }
            headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
        // The session's own cookie, held here and never given to the page. `/api/auth/*` is the only
        // path that has ever needed it — the server scopes it there — so it is the only path it goes to.
        const cookie = this.options.session.refreshCookie();
        if (cookie && url.pathname.startsWith("/api/auth/")) {
            headers.set("cookie", cookie);
        }

        const hasBody = request.method !== "GET" && request.method !== "HEAD";
        const upstream = await fetch(target, {
            method: request.method,
            headers,
            body: hasBody ? (Readable.toWeb(request) as ReadableStream<Uint8Array>) : undefined,
            // Required by undici whenever the body is a stream: we are not waiting for the response
            // before finishing the request.
            ...(hasBody && { duplex: "half" }),
            redirect: "manual"
        });

        const out: Record<string, string | string[]> = {};
        upstream.headers.forEach((value, name) => {
            if (hopByHop.has(name)) {
                return;
            }
            if (name === "set-cookie") {
                // Taken, not passed on. See the class comment: the session lives in this process.
                return;
            }
            out[name] = value;
        });
        const setCookie = upstream.headers.getSetCookie?.() ?? [];
        if (setCookie.length > 0) {
            this.options.session.absorbCookies(setCookie);
        }

        response.writeHead(upstream.status, out);
        if (upstream.body) {
            await Readable.fromWeb(upstream.body as never).pipe(response);
        } else {
            response.end();
        }
    }

    /**
     * The one WebSocket, forwarded byte for byte.
     *
     * Nothing here parses a frame. An upgrade is an HTTP request whose answer turns the connection
     * into a pipe, so the request is replayed upstream and the two sockets are joined — which means
     * the sync, presence, notification and agent channels all work with no knowledge of any of them.
     */
    private async upgrade(request: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const cookies = request.headers.cookie ?? "";
        const permitted =
            request.headers[launchHeader] === this.secret ||
            cookies.split(";").some((part) => part.trim() === `${launchCookie}=${this.secret}`);
        const remote = this.options.session.serverUrl();
        if (!permitted || !remote) {
            socket.destroy();
            return;
        }

        const target = new URL(url.pathname + url.search, remote);
        const secure = target.protocol === "https:";
        const port = Number(target.port || (secure ? 443 : 80));
        const upstream = secure
            ? connectTls({ host: target.hostname, port, servername: target.hostname })
            : connectTcp({ host: target.hostname, port });

        upstream.on("error", (error) => {
            this.options.log.warn({ err: error }, "upstream socket failed");
            socket.destroy();
        });
        socket.on("error", () => upstream.destroy());

        await new Promise<void>((resolve) => upstream.once(secure ? "secureConnect" : "connect", resolve));

        const lines = [`GET ${target.pathname}${target.search} HTTP/1.1`, `Host: ${target.host}`];
        for (const [name, value] of Object.entries(request.headers)) {
            if (value === undefined || name === "host" || name === "cookie") {
                continue;
            }
            lines.push(`${name}: ${Array.isArray(value) ? value.join(", ") : value}`);
        }
        upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
        if (head.length > 0) {
            upstream.write(head);
        }
        upstream.pipe(socket);
        socket.pipe(upstream);
    }
}

/** Headers that describe *this* connection and must not be forwarded onto the next one. */
const hopByHop = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-length",
    "host"
]);
