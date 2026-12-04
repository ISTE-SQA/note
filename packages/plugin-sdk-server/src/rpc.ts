import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { PluginRpcEnvelope } from "@note/protocol";
import { answerBundle } from "./bundle.js";
import { silentLogger, type Logger } from "./logger.js";

/**
 * The inbound half of a plugin service (ADR 0010).
 *
 * Everything else in this SDK is the service calling the platform. This is the platform calling the
 * service: a person pressed "send", the platform checked that they may, and now something has to
 * actually talk SMTP. It is a small HTTP listener rather than a framework because a plugin service's
 * entire public surface is one route, and a dependency for one route is a dependency too many.
 *
 * **The call is authenticated by the service's own token.** The platform holds a sealed copy and
 * presents it as a bearer credential; a request without it is refused before the body is read. That
 * is the whole proof — a service that skipped this check would take orders from anyone who could
 * reach its port.
 */

export type RpcHandler = (envelope: PluginRpcEnvelope) => Promise<unknown> | unknown;

/** A service's whole answer surface: capability and action names to the code behind them. */
export type RpcHandlers = Record<string, RpcHandler>;

export interface RpcServerOptions {
    /** The service token, the same value the platform was given at issue time. */
    token: string;
    port: number;
    /** Defaults to every interface, because a service normally runs in its own container. */
    host?: string;
    /** Keyed by action name. An action with no handler is a 404, not a silent success. */
    handlers: RpcHandlers;
    logger?: Logger;
    /**
     * The plugin's built `dist/` directory (`bundleBeside(import.meta.url)`), served unauthenticated
     * at `/plugin.json` and `/assets/*` so the platform can install the plugin from this service's URL
     * (ADR 0233). Omitted, the service serves no bundle.
     */
    bundle?: string;
}

export interface RpcServer {
    readonly server: Server;
    /** Resolves once the port is accepting connections. */
    listening: Promise<number>;
    close(): Promise<void>;
}

/** Constant-time, and false rather than throwing when the lengths differ. */
function tokenMatches(presented: string, expected: string): boolean {
    const a = Buffer.from(presented, "utf8");
    const b = Buffer.from(expected, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
}

function send(response: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    response.end(payload);
}

/** Bounded because the body is attacker-shaped until the token has been checked, and even after. */
const maxBodyBytes = 8 * 1024 * 1024;

async function readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
        const buffer = chunk as Buffer;
        total += buffer.length;
        if (total > maxBodyBytes) {
            throw new Error("Request body too large");
        }
        chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
}

/**
 * Answers one request: `/health` and the bundle unauthenticated, `POST /rpc` with the service token, its envelope
 * dispatched to the handler for its action. Every outcome is answered with a JSON reply.
 */
async function answerRpc(
    request: IncomingMessage,
    response: ServerResponse,
    options: RpcServerOptions,
    logger: Logger
): Promise<void> {
    // A liveness probe, unauthenticated on purpose: it discloses nothing and a container
    // runtime has no credential to offer.
    if (request.method === "GET" && request.url === "/health") {
        send(response, 200, { status: "ok" });
        return;
    }
    if (options.bundle && (await answerBundle(request, response, options.bundle))) {
        return;
    }
    if (request.method !== "POST" || request.url !== "/rpc") {
        send(response, 404, { error: "not_found" });
        return;
    }

    const header = request.headers.authorization ?? "";
    const presented = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
    if (!presented || !tokenMatches(presented, options.token)) {
        logger.warn("rejected an RPC call with a bad or missing token");
        send(response, 401, { error: "unauthorized" });
        return;
    }

    let envelope: PluginRpcEnvelope;
    try {
        envelope = JSON.parse(await readBody(request)) as PluginRpcEnvelope;
    } catch {
        send(response, 400, { error: "bad_request" });
        return;
    }

    const handler = options.handlers[envelope.action];
    if (!handler) {
        send(response, 404, { error: "unknown_action", action: envelope.action });
        return;
    }

    try {
        const result = await handler(envelope);
        send(response, 200, { result });
    } catch (error) {
        // The platform turns any non-2xx into "the service refused that action", which is all
        // the browser needs; the reason belongs in this service's own log, where whoever
        // operates it will look.
        logger.error(`RPC action ${envelope.action} failed`, error);
        send(response, 500, { error: "action_failed" });
    }
}

/**
 * The HTTP server a plugin service answers the platform's RPC calls on, with an unauthenticated
 * `/health` and, given `bundle`, the plugin's own frontend bundle beside it.
 */
export function serveRpc(options: RpcServerOptions): RpcServer {
    const logger = options.logger ?? silentLogger;

    const server = createServer((request, response) => {
        void answerRpc(request, response, options, logger);
    });

    const listening = new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(options.port, options.host ?? "0.0.0.0", () => {
            const address = server.address();
            resolve(typeof address === "object" && address ? address.port : options.port);
        });
    });

    return {
        server,
        listening,
        close: () =>
            new Promise<void>((resolve) => {
                server.close(() => resolve());
                // Otherwise a keep-alive connection from the platform holds the process open for as
                // long as the platform feels like keeping it.
                server.closeAllConnections();
            })
    };
}
