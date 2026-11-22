import type { IncomingMessage, ServerResponse } from "node:http";
import { acceptsEncodingHeader } from "@note/protocol";

/**
 * Headers and bodies as they cross the proxy: which headers go on to the next hop and which come
 * back to the window, how a request body is read and an answer's body streamed and collected.
 *
 * A module of its own because none of it knows anything about the copy or the session — it is the
 * HTTP plumbing every path through the origin shares, and the place the rules about what a header
 * means for *this* connection live.
 */

/**
 * How big a response may be and still be kept.
 *
 * Storing one means holding it in memory on the way past, because the store takes a buffer and the
 * proxy streams. A 500 MB attachment through a 64 MB window is streamed and not stored, which is the
 * right trade for the one case it costs anything: the thing you cannot read offline is a video you
 * have watched once.
 */
export const storableBytes = 64 * 1024 * 1024;

/**
 * Headers that describe a body `fetch` has already undone.
 *
 * `fetch` decodes a compressed answer as it reads it, so what reaches the window is the plain bytes
 * and a `Content-Encoding` beside them would be a lie the window's network stack acts on — it tries to
 * inflate JSON and fails the request. Every build up to 1.0.21 forwarded it, which is why the server
 * compresses nothing for those (`packages/server/src/http/transport.ts`).
 */
export const decodedAway = new Set(["content-encoding"]);

/** Headers that describe *this* connection and must not be forwarded onto the next one. */
export const hopByHop = new Set([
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

/**
 * Asks the server for its compressed, validated answers: this proxy decodes before the window sees
 * anything ({@link decodedAway}), and says so, because the server cannot tell it from 1.0.21 by the
 * window's user agent. The encodings are the ones `fetch` can undo, not the ones the window offered.
 */
export function optIntoEncoding(headers: Headers): void {
    headers.set("accept-encoding", "br, gzip, deflate");
    headers.set(acceptsEncodingHeader, "1");
}

/** The window's request headers as they go upstream: less hop-by-hop ones, the cookie and the host. */
export function windowHeaders(request: IncomingMessage): Headers {
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
        if (value === undefined || hopByHop.has(name) || name === "cookie" || name === "host") {
            continue;
        }
        headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    return headers;
}

/** The `Range` a request asked for, if it asked for one part of a file. */
export function rangeOf(request: IncomingMessage): string | undefined {
    const header = request.headers.range;
    return typeof header === "string" && header ? header : undefined;
}

/** The bearer a request carries, or nothing. */
export function bearerOf(request: IncomingMessage): string | undefined {
    const header = request.headers.authorization;
    return typeof header === "string" && header.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
}

/** Reads a request body into memory. Only used for a plugin call, which is a small JSON object. */
export async function collect(request: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
        chunks.push(Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks);
}

/**
 * The upstream headers the window is given: none that are hop-by-hop or describe an encoding `fetch`
 * already undid, and never `set-cookie`.
 */
export function relayedHeaders(upstream: Response): Record<string, string | string[]> {
    const out: Record<string, string | string[]> = {};
    const decoded = upstream.headers.has("content-encoding");
    upstream.headers.forEach((value, name) => {
        /*
         * **The length, when it is still the length of what is sent** — a body `fetch` did not
         * decode. It is hop-by-hop in general, because a decoded body is longer than the length
         * the server gave; but a file that was not compressed arrives byte for byte, and without
         * its length the Android app's download of a file the copy does not hold could only say
         * "busy", never how far it was (`DownloadService.kt`), and could not tell a file the
         * server stopped sending half way from a whole one.
         */
        if (name === "content-length" && !decoded) {
            out[name] = value;
            return;
        }
        if (hopByHop.has(name) || decodedAway.has(name)) {
            return;
        }
        if (name === "set-cookie") {
            // Taken, not passed on. See the class comment: the session lives in this process.
            return;
        }
        out[name] = value;
    });
    return out;
}

/** A fetched response's headers as the window may see them: no hop-by-hop, decoded-away or cookie header. */
export function jsonHeaders(upstream: Response): Record<string, string> {
    const out: Record<string, string> = {};
    upstream.headers.forEach((value, name) => {
        if (!hopByHop.has(name) && !decodedAway.has(name) && name !== "set-cookie") {
            out[name] = value;
        }
    });
    return out;
}

/** Hands a fetched response back through the proxy, headers and all. */
export async function pipeJson(upstream: Response, response: ServerResponse): Promise<void> {
    response.writeHead(upstream.status, jsonHeaders(upstream));
    response.end(Buffer.from(await upstream.arrayBuffer()));
}

/**
 * Streams a body to the window and collects it as it goes, up to {@link storableBytes}. The whole
 * body once the last chunk has been written, or undefined when it was too large to keep.
 */
export async function streamCollecting(
    body: AsyncIterable<Uint8Array>,
    response: ServerResponse
): Promise<Buffer | undefined> {
    const chunks: Buffer[] = [];
    let total = 0;
    let storable = true;
    for await (const chunk of body) {
        const buffer = Buffer.from(chunk);
        response.write(buffer);
        if (storable) {
            total += buffer.length;
            if (total > storableBytes) {
                storable = false;
                chunks.length = 0;
            } else {
                chunks.push(buffer);
            }
        }
    }
    response.end();
    if (!storable) {
        return undefined;
    }
    return Buffer.concat(chunks);
}
