import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { Readable, pipeline } from "node:stream";
import { promisify } from "node:util";
import { brotliCompress, constants, createBrotliCompress, createGzip, gzip } from "node:zlib";
import { acceptsEncodingHeader } from "@note/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { matchesEtag } from "./etag.js";

/**
 * What the API sends, sent once and sent small: entity tags on every GET it answers in full, and
 * compression on what is left.
 *
 * **Validators first.** Most of what a window reads is what it read a minute ago — the plugin
 * registry and the container types on every load, a rail of rooms re-listed on every nudge, a copy
 * of the desktop app re-reading behind its own answer (ADR 0135). A weak `ETag` over the body makes
 * each of those a `304` of a few hundred bytes when nothing changed, and costs a hash. The body is
 * still made — this saves the wire, not the database — and `private, no-cache` makes the browser
 * keep the body and ask every time, so nothing is ever answered without the server agreeing.
 *
 * **Then compression** — JSON above all, and the plugins' code.
 *
 * Nothing on the wire was compressed before this, and the API is JSON: a page of fifty chat messages,
 * a people folder, a rail of rooms. JSON of that shape is five to ten times smaller as brotli, and
 * every one of those bytes was going over a phone's data plan.
 *
 * **Who may be sent a compressed body is the whole difficulty**, and it is not the browser. The
 * desktop app and the Android app (they share `packages/desktop/src/core.ts`) put a proxy between the
 * window and this server: the window's own `Accept-Encoding` goes up with the request, Node's `fetch`
 * *decodes* the answer, and the proxy then copied every upstream header — `content-encoding`
 * included — onto a body that was no longer encoded. The window's network stack tries to inflate
 * plain JSON and the request fails. That code is in every installed app and a shell update cannot
 * reach it (CLAUDE.md, "Releasing the desktop app"), so the server must never compress for it.
 *
 * So the rule is an allowlist, not a denylist:
 *
 * - a request that says {@link acceptsEncodingHeader} is from a client that decodes what it forwards
 *   (the desktop core from 1.0.22 on), and is compressed;
 * - a browser is compressed — a user agent that starts `Mozilla/` and is neither Electron nor the
 *   Android WebView, both of which reach this server only *through* that proxy;
 * - everything else — `node`, `curl`, the plugin services, an old app's own background fetches — is
 *   sent exactly what it was sent before.
 *
 * The WebSocket is the other half and needs none of this: `permessage-deflate` is negotiated per
 * connection by both ends, and the desktop core's socket is `ws`, which offers it by default. See
 * `app.ts`.
 */
export { acceptsEncodingHeader };

/** Below this, the headers the encoding adds and the CPU it costs are not worth the bytes saved. */
const minimumBytes = 1024;

/** Brotli at 4 is about gzip's speed with a better ratio, which is right for JSON made per request. */
const dynamicQuality = 4;
/** Content-hashed files are compressed once and kept, so they can afford to be compressed hard. */
const immutableQuality = 9;

const compressible =
    /^(application\/(json|javascript|wasm|xml|[a-z.+-]*\+json|[a-z.+-]*\+xml)|text\/(?!event-stream)[a-z.+-]+|image\/svg\+xml)/;

type Encoding = "br" | "gzip";

const brotli = promisify(brotliCompress);
const gzipped = promisify(gzip);

/**
 * Whether this request is a desktop or Android window, reaching the server through an installed
 * app's proxy that has not said it copes with what this file does.
 *
 * That proxy is the 1.0.21 / 1.0.1 origin, and it gets neither half: not compression (it forwards the
 * encoding with a body `fetch` already decoded) and **not a 304 either**. It only writes a 200 into the
 * offline copy, and it forwards the window's own `If-None-Match` — so a window whose HTTP cache
 * outlived the copy (a server switch, a second account, an evicted row) would be told "unchanged"
 * about something the copy no longer holds, and the copy would never be filled again.
 */
export function behindAppProxy(headers: IncomingHttpHeaders): boolean {
    if (headers[acceptsEncodingHeader] === "1") {
        return false;
    }
    return /Electron\/|NoteAndroid\/|; wv\)/.test(headers["user-agent"] ?? "");
}

/** Whether this caller decodes what it is sent before anybody else sees it. See the file comment. */
export function mayCompress(headers: IncomingHttpHeaders): boolean {
    if (headers[acceptsEncodingHeader] === "1") {
        return true;
    }
    return (headers["user-agent"] ?? "").startsWith("Mozilla/") && !behindAppProxy(headers);
}

/** The encoding to use, from what the caller accepts: brotli where it can, gzip where it cannot. */
export function chooseEncoding(headers: IncomingHttpHeaders): Encoding | undefined {
    if (!mayCompress(headers)) {
        return undefined;
    }
    const accepted = new Map<string, number>();
    for (const part of String(headers["accept-encoding"] ?? "").split(",")) {
        const [name, ...params] = part.trim().toLowerCase().split(";");
        if (!name) {
            continue;
        }
        const q = params.map((param) => /^\s*q=([0-9.]+)\s*$/.exec(param)?.[1]).find(Boolean);
        accepted.set(name, q === undefined ? 1 : Number(q));
    }
    const allowed = (name: string) => (accepted.get(name) ?? accepted.get("*") ?? 0) > 0;
    if (allowed("br")) {
        return "br";
    }
    if (allowed("gzip")) {
        return "gzip";
    }
    return undefined;
}

/**
 * Compressed copies of immutable responses, by encoding and a hash of the bytes.
 *
 * A plugin's entry file is hundreds of kilobytes and is asked for by every window that loads the
 * plugin; compressing it at a high quality every time would be the slowest thing this server does.
 * Keyed by the bytes and not the URL, so a query string cannot make every request a miss on a route
 * that needs no sign-in. Bounded by bytes, oldest first, and a compression already running is
 * awaited rather than started again — a plugin upgrade is every open window asking at once.
 */
class CompressedCache {
    private readonly entries = new Map<string, Buffer>();
    private readonly running = new Map<string, Promise<Buffer>>();
    private bytes = 0;

    constructor(private readonly maxBytes: number) {}

    /** Whether a body of this size is kept at all; one that is not is compressed as cheaply as a JSON answer. */
    fits(size: number): boolean {
        return size <= this.maxBytes / 4;
    }

    async get(key: string, make: () => Promise<Buffer>): Promise<Buffer> {
        const hit = this.entries.get(key);
        if (hit) {
            this.entries.delete(key);
            this.entries.set(key, hit);
            return hit;
        }
        let pending = this.running.get(key);
        if (!pending) {
            pending = make()
                .then((value) => {
                    this.set(key, value);
                    return value;
                })
                .finally(() => this.running.delete(key));
            this.running.set(key, pending);
        }
        return pending;
    }

    private set(key: string, value: Buffer): void {
        if (!this.fits(value.length) || this.entries.has(key)) {
            return;
        }
        this.entries.set(key, value);
        this.bytes += value.length;
        for (const [oldest, buffer] of this.entries) {
            if (this.bytes <= this.maxBytes) {
                break;
            }
            this.entries.delete(oldest);
            this.bytes -= buffer.length;
        }
    }
}

/** One whole body in one encoding: brotli in text mode at `quality`, or gzip at 9 or 6 to match. */
async function encode(body: Buffer, encoding: Encoding, quality: number): Promise<Buffer> {
    if (encoding === "br") {
        return brotli(body, {
            params: {
                [constants.BROTLI_PARAM_QUALITY]: quality,
                [constants.BROTLI_PARAM_SIZE_HINT]: body.length,
                [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT
            }
        });
    }
    return gzipped(body, { level: quality >= immutableQuality ? 9 : 6 });
}

/** The reply's content type, lower-cased; empty when none is set yet. */
function contentTypeOf(reply: FastifyReply): string {
    const value = reply.getHeader("content-type");
    return typeof value === "string" ? value.toLowerCase() : "";
}

/** Whether this answer is left as it is: no body, already encoded, a range, or not compressible. */
function skip(request: FastifyRequest, reply: FastifyReply): boolean {
    if (request.method === "HEAD" || reply.statusCode === 204 || reply.statusCode === 304) {
        return true;
    }
    if (reply.hasHeader("content-encoding") || reply.hasHeader("content-range")) {
        return true;
    }
    return !compressible.test(contentTypeOf(reply));
}

/**
 * Adds the two `onSend` hooks every answer goes through: `Server-Timing`, then the ETag, 304 and
 * compression handling the file comment describes. `cacheBytes` bounds the immutable-body cache.
 */
export function registerTransport(app: FastifyInstance, options: { cacheBytes?: number } = {}): void {
    const cache = new CompressedCache(options.cacheBytes ?? 64 * 1024 * 1024);

    /*
     * How long the handler took, for the caller's resource timing (2026-10-15). An open exported from
     * a phone showed one route at 530 ms where its neighbours took 30, and nothing on the phone can
     * say whether that was this process or the way here. Same-origin, so no `Timing-Allow-Origin`;
     * the Android app's local origin passes it on and adds its own `upstream` beside it.
     */
    app.addHook("onSend", async (_request, reply, payload) => {
        reply.header("server-timing", `app;dur=${reply.elapsedTime.toFixed(1)}`);
        return payload;
    });

    app.addHook("onSend", async (request, reply, payload) => {
        if (payload === null || payload === undefined || skip(request, reply)) {
            return payload;
        }
        setVary(reply);
        if (notModified(request, reply, payload)) {
            return "";
        }
        const encoding = chooseEncoding(request.headers);
        if (!encoding) {
            return payload;
        }

        if (payload instanceof Readable) {
            return compressStream(reply, payload, encoding);
        }

        const body = wholeBody(payload);
        if (!body || body.length < minimumBytes) {
            return payload;
        }

        const encoded = await encodeBody(cache, reply, body, encoding);
        if (encoded.length >= body.length) {
            return payload;
        }
        reply.header("content-encoding", encoding);
        reply.header("content-length", encoded.length);
        return encoded;
    });
}

/** A string or buffer payload as one buffer; `undefined` for anything else, a stream included. */
function wholeBody(payload: unknown): Buffer | undefined {
    return typeof payload === "string" ? Buffer.from(payload) : Buffer.isBuffer(payload) ? payload : undefined;
}

/** Adds what every compressible answer varies by to its `Vary` header. */
function setVary(reply: FastifyReply): void {
    // Whatever this answer is, a cache in between must not give it to a caller that asked with a
    // different `Accept-Encoding`, or with a different agent — the one thing it depends on. Set
    // first, because a 304 carries it too.
    let vary = reply.getHeader("vary");
    for (const name of ["accept-encoding", "user-agent", acceptsEncodingHeader]) {
        vary = appendVary(vary, name);
    }
    reply.header("vary", vary as string);
}

/**
 * Gives a whole `GET` 200 with no ETag of its own a weak one over its bytes, and turns the reply into
 * a 304 when the caller already holds them. `true` when it did — the body is then to be empty.
 */
function notModified(request: FastifyRequest, reply: FastifyReply, payload: unknown): boolean {
    if (
        request.method !== "GET" ||
        reply.statusCode !== 200 ||
        reply.hasHeader("etag") ||
        behindAppProxy(request.headers)
    ) {
        return false;
    }
    const whole = wholeBody(payload);
    if (!whole) {
        return false;
    }
    const etag = `W/"${createHash("sha1").update(whole).digest("base64url")}"`;
    reply.header("etag", etag);
    if (!reply.hasHeader("cache-control")) {
        reply.header("cache-control", "private, no-cache");
    }
    const asked = request.headers["if-none-match"];
    if (asked && matchesEtag(asked, etag)) {
        reply.code(304);
        reply.removeHeader("content-length");
        reply.removeHeader("content-type");
        return true;
    }
    return false;
}

/** A streamed payload, compressed on its way out. */
function compressStream(reply: FastifyReply, payload: Readable, encoding: Encoding) {
    reply.header("content-encoding", encoding);
    reply.removeHeader("content-length");
    const stream =
        encoding === "br"
            ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: dynamicQuality } })
            : createGzip();
    // `pipeline`, not `pipe`: a reader who goes away destroys what Fastify was handed — the
    // compressor — and `pipe` would leave the source open behind it. For a blob that is a
    // socket to the object store, and the pool of those is fifty.
    return pipeline(payload, stream, () => undefined);
}

/**
 * A whole body, encoded: an `immutable` one at the highest quality and kept in the cache, anything
 * else at the dynamic quality and not kept.
 */
async function encodeBody(
    cache: CompressedCache,
    reply: FastifyReply,
    body: Buffer,
    encoding: Encoding
): Promise<Buffer> {
    const cacheControl = String(reply.getHeader("cache-control") ?? "");
    const immutable = cacheControl.includes("immutable");
    if (immutable && cache.fits(body.length)) {
        const key = `${encoding} ${createHash("sha1").update(body).digest("base64url")}`;
        return cache.get(key, () => encode(body, encoding, immutableQuality));
    }
    return encode(body, encoding, dynamicQuality);
}

/** A `Vary` value with `name` added, unless it is already there or the value is `*`. */
function appendVary(existing: unknown, name: string): string {
    const current = typeof existing === "string" ? existing : Array.isArray(existing) ? existing.join(", ") : "";
    const names = current
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
    if (names.some((entry) => entry === "*" || entry.toLowerCase() === name)) {
        return current;
    }
    return [...names, name].join(", ");
}
