import {
    createServer,
    request as httpRequest,
    type IncomingHttpHeaders,
    type IncomingMessage,
    type Server
} from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { Logger } from "./logger.js";

/**
 * The export page's origin, on loopback, inside this process (ADR 0006).
 *
 * The platform names the page to load as `PUBLIC_ORIGIN/export/:id`, which is the address a person's
 * browser uses. A pod is not a person's browser: on an instance served under a hosts-file name and a
 * private CA, the render pod can neither resolve that name nor trust the certificate behind it, and
 * every export failed before the page drew anything.
 *
 * The page itself does not care where it is served from. It asks for `/api/...` relative to itself,
 * opens its socket from `window.location` and its CSP says `'self'` — so all it needs is one origin
 * that answers the shell and the API together, which is what the gateway is to a person. This is that
 * origin for Chromium: `/api` goes to {@link ShellProxyTargets.api} (upgrades included, because a
 * document arrives over the socket), everything else to {@link ShellProxyTargets.shell}, both of them
 * in-cluster addresses that need neither DNS outside the cluster nor TLS.
 *
 * **Loopback, not a Service.** `http://127.0.0.1` is a secure context to Chromium, so nothing a plugin
 * uses in its exportable projection is withheld for being plain HTTP; and nothing outside this pod can
 * reach it.
 *
 * **`/api/internal` is refused here**, as the gateway refuses it. This pod's address is on the
 * allowlist those routes check, and the page runs plugin code — the shared secret still guards them,
 * but a page has no business on that prefix at all.
 */

export interface ShellProxyTargets {
    /** Where `/api` goes — the platform's in-cluster address, the same one as `API_ORIGIN`. */
    api: string;
    /** Where everything else goes — the static shell, e.g. `http://note-client.<ns>.svc.cluster.local`. */
    shell: string;
}

/** Headers that describe one connection and must not be carried onto the next (RFC 9110 §7.6.1). */
const hopByHop = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade"
]);

/**
 * The loopback origin described above: `/api` (upgrades included) from the API's in-cluster address,
 * everything else from the shell's, so an export page loads without the public address.
 */
export class ShellProxy {
    private server: Server | undefined;
    /** Upgraded sockets are not the HTTP server's any more, so closing it would leave them open. */
    private readonly tunnels = new Set<Duplex>();

    constructor(
        private readonly targets: ShellProxyTargets,
        private readonly log: Logger
    ) {}

    /** Listens on an ephemeral loopback port and answers the origin to load pages from. */
    async start(): Promise<string> {
        const server = createServer((request, response) => {
            const target = this.route(request.url);
            if (target.kind === "refused") {
                response.writeHead(target.status, { "content-type": "text/plain" }).end(`${target.status}\n`);
                return;
            }
            const upstream = send(target.url, request.method ?? "GET", forwardHeaders(request.headers, false));
            upstream.on("response", (answer) => {
                response.writeHead(answer.statusCode ?? 502, answer.statusMessage, stripHopByHop(answer.headers));
                answer.pipe(response);
            });
            upstream.on("error", (error) => {
                this.log.warn({ err: error, path: target.url.pathname }, "the export page's upstream failed");
                if (!response.headersSent) {
                    response.writeHead(502, { "content-type": "text/plain" });
                }
                response.end();
            });
            request.pipe(upstream);
        });

        server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
            const target = this.route(request.url);
            if (target.kind !== "api") {
                // A shell path has nothing to upgrade to; only the platform's socket lives under /api.
                const status = target.kind === "refused" ? target.status : 404;
                socket.end(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
                return;
            }
            this.tunnel(target.url, request, socket, head);
        });

        this.server = server;
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
                server.off("error", reject);
                resolve();
            });
        });
        const { port } = server.address() as AddressInfo;
        return `http://127.0.0.1:${port}`;
    }

    async close(): Promise<void> {
        const server = this.server;
        this.server = undefined;
        for (const socket of this.tunnels) {
            socket.destroy();
        }
        this.tunnels.clear();
        if (!server) {
            return;
        }
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    /**
     * Which upstream a request path belongs to, judged on the path as the platform will read it.
     * `new URL` resolves dot segments; the percent-decoding and the collapsed slashes are for the
     * check only, so `/api/%69nternal` and `/api//internal` are refused rather than waved through on
     * spelling while the request is forwarded exactly as it was normalised.
     */
    private route(raw: string | undefined): { kind: "api" | "shell"; url: URL } | { kind: "refused"; status: number } {
        const requested = new URL(raw ?? "/", "http://loopback");
        let judged: string;
        try {
            judged = decodeURIComponent(requested.pathname).replace(/\/{2,}/g, "/");
        } catch {
            return { kind: "refused", status: 400 };
        }
        const isApi = judged === "/api" || judged.startsWith("/api/");
        if (isApi && (judged === "/api/internal" || judged.startsWith("/api/internal/"))) {
            return { kind: "refused", status: 404 };
        }
        const base = isApi ? this.targets.api : this.targets.shell;
        return { kind: isApi ? "api" : "shell", url: new URL(`${requested.pathname}${requested.search}`, base) };
    }

    /**
     * A WebSocket (or any upgrade) under `/api`, as a byte pipe once the platform agrees to it. What
     * the platform answers — 101 or a refusal — is written back verbatim, so an unauthenticated socket
     * fails in the page exactly as it would through the gateway.
     */
    private tunnel(url: URL, request: IncomingMessage, client: Duplex, head: Buffer): void {
        const upstream = send(url, request.method ?? "GET", forwardHeaders(request.headers, true));
        const fail = (error?: Error): void => {
            if (error) {
                this.log.warn({ err: error, path: url.pathname }, "the export page's socket failed");
            }
            client.destroy();
        };

        upstream.on("upgrade", (answer, server: Socket, serverHead: Buffer) => {
            client.write(statusBlock(answer));
            if (serverHead.length > 0) {
                client.write(serverHead);
            }
            if (head.length > 0) {
                server.write(head);
            }
            this.tunnels.add(client);
            this.tunnels.add(server);
            const end = (): void => {
                this.tunnels.delete(client);
                this.tunnels.delete(server);
                client.destroy();
                server.destroy();
            };
            server.on("error", end).on("close", end);
            client.on("error", end).on("close", end);
            server.pipe(client).pipe(server);
        });
        upstream.on("response", (answer) => {
            // The platform declined to upgrade. Its answer is the page's answer.
            client.write(statusBlock(answer));
            answer.pipe(client);
        });
        upstream.on("error", fail);
        client.on("error", () => upstream.destroy());
        upstream.end();
    }
}

/**
 * The job's page on another origin: the path, the query (the render token is in it) and the fragment
 * carried over unchanged, only the scheme, host and port replaced.
 */
export function pageUrl(jobUrl: string, origin: string): string {
    const job = new URL(jobUrl);
    return new URL(`${job.pathname}${job.search}${job.hash}`, origin).toString();
}

function send(url: URL, method: string, headers: IncomingHttpHeaders) {
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    return request(url, { method, headers: { ...headers, host: url.host } });
}

/** The request's own headers, minus the ones about this hop. An upgrade keeps the two that ask for one. */
function forwardHeaders(headers: IncomingHttpHeaders, upgrade: boolean): IncomingHttpHeaders {
    const forwarded = stripHopByHop(headers);
    if (upgrade) {
        forwarded.connection = "Upgrade";
        if (headers.upgrade) {
            forwarded.upgrade = headers.upgrade;
        }
    }
    return forwarded;
}

function stripHopByHop(headers: IncomingHttpHeaders): IncomingHttpHeaders {
    const kept: IncomingHttpHeaders = {};
    for (const [name, value] of Object.entries(headers)) {
        if (!hopByHop.has(name.toLowerCase())) {
            kept[name] = value;
        }
    }
    return kept;
}

/** A status line and headers, written by hand because an upgraded socket has no response object. */
function statusBlock(answer: IncomingMessage): string {
    const lines = [`HTTP/1.1 ${answer.statusCode ?? 502} ${answer.statusMessage ?? ""}`];
    for (let at = 0; at + 1 < answer.rawHeaders.length; at += 2) {
        lines.push(`${answer.rawHeaders[at]}: ${answer.rawHeaders[at + 1]}`);
    }
    return `${lines.join("\r\n")}\r\n\r\n`;
}
