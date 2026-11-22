import type { IncomingMessage } from "node:http";
import { connect as connectTcp, type Socket } from "node:net";
import { URL } from "node:url";
import { connectVerified } from "../tls/verify.js";
import type { OriginContext } from "./context.js";

/**
 * The one WebSocket (ADR 0002, 0042): handed to the local peer when there is one, and otherwise
 * joined to the server's byte for byte.
 *
 * A module of its own because an upgrade leaves HTTP behind — a socket rather than a response, a
 * raw request head rather than `fetch` — and shares nothing with the request paths but the session's
 * server address.
 */

/**
 * The one WebSocket, forwarded byte for byte, once the launch secret has let it in. `url` is the
 * upgrade's own, parsed against this origin.
 *
 * Nothing here parses a frame. An upgrade is an HTTP request whose answer turns the connection
 * into a pipe, so the request is replayed upstream and the two sockets are joined — which means
 * the sync, presence, notification and agent channels all work with no knowledge of any of them.
 */
export async function joinSocket(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    socket: Socket,
    head: Buffer
): Promise<void> {
    const remote = ctx.options.session.serverUrl();

    // With a local peer, this process *is* the other end: it answers subscribes from the
    // documents it holds and keeps its own socket to the server. Without one there is nothing to
    // terminate the protocol with, so the two sockets are joined and neither end knows.
    if (ctx.options.gateway && url.pathname === "/api/ws") {
        ctx.options.gateway.handleUpgrade(request, socket, head);
        return;
    }

    if (!remote) {
        socket.destroy();
        return;
    }
    const target = new URL(url.pathname + url.search, remote);
    const secure = target.protocol === "https:";
    const port = Number(target.port || (secure ? 443 : 80));
    let upstream: Socket;
    try {
        upstream = secure
            ? await connectVerified({ host: target.hostname, port, servername: target.hostname })
            : connectTcp({ host: target.hostname, port });
    } catch (error) {
        ctx.options.log.warn({ err: error }, "upstream socket failed");
        socket.destroy();
        return;
    }

    upstream.on("error", (error) => {
        ctx.options.log.warn({ err: error }, "upstream socket failed");
        socket.destroy();
    });
    socket.on("error", () => upstream.destroy());

    // A secure socket has already connected — the TLS handshake and its certificate check
    // (tls/verify.ts) finish before it is handed over — so there is no event left to wait for.
    // Only a plain socket still has one.
    if (!secure) {
        await new Promise<void>((resolve) => upstream.once("connect", resolve));
    }

    upstream.write(upgradeHead(request, target));
    if (head.length > 0) {
        upstream.write(head);
    }
    upstream.pipe(socket);
    socket.pipe(upstream);
}

/** The upgrade request as it is replayed to `target`: its own headers, less the host and the cookie. */
function upgradeHead(request: IncomingMessage, target: URL): string {
    const lines = [`GET ${target.pathname}${target.search} HTTP/1.1`, `Host: ${target.host}`];
    for (const [name, value] of Object.entries(request.headers)) {
        if (value === undefined || name === "host" || name === "cookie") {
            continue;
        }
        lines.push(`${name}: ${Array.isArray(value) ? value.join(", ") : value}`);
    }
    return `${lines.join("\r\n")}\r\n\r\n`;
}
