import { createHash } from "node:crypto";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit, { normalizeIP } from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import { registerTransport } from "./transport.js";
import { LogController, fastify, type FastifyInstance, type FastifyRequest } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import type { Config } from "../config.js";
import { loggerOptions } from "../logger.js";
import type { BuildOptions } from "./app.js";
import { registerErrorHandler } from "./error-handler.js";
import { unsupportedMediaType } from "./errors.js";

/*
 * The HTTP stack `buildApp` starts from: the bare Fastify instance, and the plugins every route goes
 * through — helmet, CORS, cookies, the two-bucket rate limiter, the transport and the websocket
 * plugin. A module of its own because none of it knows about a single service; it is what the
 * process speaks, not what it does.
 */

/** The bare Fastify instance: logger, proxy trust, body limit, zod compilers and the error handler. */
export function createServer(config: Config, options: BuildOptions): FastifyInstance {
    const server = fastify({
        logger: loggerOptions(config),
        // **Named proxies, not `true` and not a hop count.** `trustProxy: true` makes `request.ip`
        // the leftmost entry of `X-Forwarded-For`, a header the client writes, so every
        // address-keyed limit here — login included — would be one forged header away from being
        // unlimited while looking from the outside exactly like a limit that worked. This was a hop
        // count for the same reason and it was not enough: a count never asks *who is connecting*,
        // so a client reaching this process directly has its own forged entries skipped back through
        // exactly as if a proxy had written them (fastify GHSA-3m5p-2c4r-xxw2, which disabled the
        // mode). A list validates the immediate peer, which is the property the other two lack.
        //
        // `false` for an empty list rather than `[]`: an empty array is a list that matches nothing,
        // which is the same answer, but `false` is the one fastify documents for "there is no proxy"
        // and is what the default configuration means.
        trustProxy: config.TRUSTED_PROXIES.length > 0 ? config.TRUSTED_PROXIES : false,
        bodyLimit: 1024 * 1024,
        logController: new LogController({
            // Health probes fire every few seconds forever; logging them buries everything else.
            // Everything other than the probes is logged, in every environment.
            disableRequestLogging: (request: FastifyRequest) => request.url.startsWith("/api/health")
        })
    });

    server.setValidatorCompiler(validatorCompiler);
    server.setSerializerCompiler(serializerCompiler);
    acceptEmptyBodies(server);
    registerErrorHandler(server);

    if (options.onRoute) {
        // Before the first `register`: the hook only sees routes added after it.
        server.addHook("onRoute", options.onRoute);
    }
    return server;
}

/**
 * A request that carries **no body** has no media type to be wrong about.
 *
 * Fastify refuses a content type it holds no parser for with 415, and a request with no body and no
 * `content-type` is one of those: `POST /api/auth/refresh` and every bodiless write this API offers
 * send exactly that. It went unnoticed for as long as an nginx stood in front, because nginx buffers
 * a request body and forwards it with `Content-Length: 0`, which Fastify reads as "no body" and
 * routes normally. A proxy that streams instead sends `Transfer-Encoding: chunked` with no content
 * type, Fastify sees a body it cannot parse, and the route is never reached — a 415 for a request
 * that is entirely legal. The desktop app forwards the window's requests as streams, so on such a
 * gateway its session refresh answered 415 for ever, the shell never got a token, and the app sat on
 * "reconnecting" until somebody signed in again.
 *
 * So an empty body parses as no body, whatever the headers say, and a body with bytes in it is a 415
 * exactly as before. Nothing is buffered to decide: the first byte settles it, and the stream is
 * dropped there. The parsers registered inside a scope of their own — `raw-body.ts` for uploads, the
 * export routes for `application/octet-stream` — keep precedence in that scope, because Fastify
 * resolves parsers per encapsulated instance.
 */
export function acceptEmptyBodies(server: FastifyInstance): void {
    server.addContentTypeParser("*", (request, payload, done) => {
        let carriedBytes = false;
        payload.on("data", () => {
            if (carriedBytes) {
                return;
            }
            carriedBytes = true;
            // Paused, never destroyed: destroying the request stream tears the connection down
            // before the reply is written, so a client that really did send the wrong type got a
            // reset instead of a 415 — and a gateway in front turns that into a 503 of its own
            // (measured, against the deployed instance). Pausing leaves the socket alone; Fastify
            // answers and closes, and the rest of the body is never read.
            payload.pause();
            const type = request.headers["content-type"] ?? "no content type";
            done(unsupportedMediaType(`Unsupported media type: ${type}`));
        });
        payload.on("end", () => {
            if (!carriedBytes) {
                done(null, undefined);
            }
        });
        payload.on("error", (error: Error) => done(error));
    });
}

/**
 * Helmet, CORS, cookies, the rate limiter, the transport and the websocket plugin — in that order,
 * and all before any route.
 */
export async function registerHttpPlugins(server: FastifyInstance, config: Config): Promise<void> {
    await server.register(helmet, {
        // The API serves JSON and WebSocket upgrades only; the client is a separate origin in
        // development and a static bundle in production. The strict CSP that governs plugin code
        // is set on the client's own responses in Milestone 2, not here.
        contentSecurityPolicy: false,
        crossOriginResourcePolicy: { policy: "same-site" }
    });

    await server.register(cors, {
        origin: [config.PUBLIC_ORIGIN],
        credentials: true,
        methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"]
    });

    await server.register(cookie, {
        secret: config.AUTH_SECRET,
        parseOptions: { sameSite: "strict" }
    });

    await registerRateLimit(server, config);

    // Before any route, so every answer this server gives goes through it. See `transport.ts`.
    registerTransport(server);

    await server.register(websocket, {
        options: {
            /*
             * For binary CRDT updates, and for the whole server: `ws` has no per-connection setter.
             * Text frames are held to far less before they are parsed — 16 KiB until a hello is
             * accepted, this file's `bodyLimit` after (`ws/frame-guard.ts`).
             */
            maxPayload: 8 * 1024 * 1024,
            /*
             * **The socket is compressed too**, when the far end asks — and both ends of every
             * socket this server holds do: browsers always offer `permessage-deflate`, and so does
             * `ws`, which is what the desktop and Android apps connect with. A container frame is
             * JSON and a snapshot is a Loro export; both shrink severalfold.
             *
             * Below a kilobyte the deflate costs more than it saves. `serverMaxWindowBits` bounds
             * what each connection holds for its compression context — about 32 KB instead of 256 —
             * because this is kept per socket for as long as the socket lives.
             */
            perMessageDeflate: {
                threshold: 1024,
                serverMaxWindowBits: 12,
                zlibDeflateOptions: { level: 4, memLevel: 7 }
            }
        }
    });
}

/**
 * Two budgets, in two buckets: what a request **costs** decides which one it spends.
 *
 * **Global**, and it was not always. `global: false` meant the limiter applied only to routes
 * that opted in, which was six of them. Everything else — search, exports, plugin RPC, blob
 * downloads, batch content reads — had no ceiling at all, which is a fine arrangement for a
 * laptop and the wrong one for an endpoint a whole university can reach.
 *
 * **But one number over both kinds was wrong in the other direction.** A `GET` here is a
 * primary-key or index read answered out of this platform's own database and object store. The
 * expensive operations are all `POST`, because each of them creates a job or a query rather than
 * fetching a row: `/search`, `/export`, `/mirror`, a plugin RPC, a turn with a model. Six hundred
 * a minute is a sensible ceiling for those and an absurd one for reading rows — and it showed up
 * as soon as something actually read a lot of them. The desktop app's "Everything" walk
 * (ADR 0041) copies an instance at four requests per container; ten thousand containers took over
 * an hour, nearly all of it asleep waiting out windows. The limit was doing nothing about load
 * and everything about making a supported feature unusable.
 *
 * So `GET` and `HEAD` spend {@link Config.API_READ_RATE_LIMIT} — thirty thousand a minute by
 * default, against a measured capacity of 800–1380 reads a second on the development box — and
 * everything else spends {@link Config.API_RATE_LIMIT}.
 *
 * **They must be separate buckets, not one bucket with two ceilings.** `max` is consulted per
 * request against a count kept per key, so sharing a key would mean a walk that had legitimately
 * made five thousand reads then failed the next `POST` — its count is over that route's lower
 * max. Reading a lot would lock you out of writing, which is a worse bug than the one being
 * fixed. The class is therefore part of the key.
 *
 * Routes that name their own `rateLimit` — login, refresh, plugin assets, and the rest — are
 * untouched by this and are already isolated: `@fastify/rate-limit` gives each of them a child
 * store of its own, so they neither spend nor are starved by these two.
 */
async function registerRateLimit(server: FastifyInstance, config: Config): Promise<void> {
    const reads = (request: { method: string }): boolean => request.method === "GET" || request.method === "HEAD";
    await server.register(rateLimit, {
        global: true,
        max: (request) => (reads(request) ? config.API_READ_RATE_LIMIT : config.API_RATE_LIMIT),
        timeWindow: "1 minute",
        // Rate limits are per account where we know it, per address otherwise. Without this an
        // office behind one NAT shares a single bucket.
        // Address **and** credential, rather than either alone.
        //
        // `request.principal` is set by a preHandler and this runs at `onRequest`, so keying on the
        // user id alone silently never fired — every authenticated request shared one address bucket,
        // and one office behind one NAT was one bucket for everybody in it. Hashing the bearer token
        // gives a stable per-session key this early, without verifying anything; folding the address
        // in as well means a caller cannot escape their own bucket by inventing tokens, because the
        // address half does not move.
        //
        // The class goes on the end, which is what makes the two budgets two buckets.
        //
        // The address is normalised — an IPv6 address to its /64, an IPv4-mapped one to the IPv4 —
        // because a client holds a whole /64 and could otherwise rotate through it for a fresh bucket
        // per request (GHSA-grpc-p53c-r64v, which `normalizeIP` in @fastify/rate-limit 11.2 exists to
        // close; a custom key generator does not get it unless it asks).
        keyGenerator: (request) => {
            const header = request.headers.authorization;
            const credential = header?.startsWith("Bearer ") ? createHash("sha256").update(header).digest("hex") : "";
            const address = normalizeIP(request.ip);
            const caller = credential ? `${address}:${credential}` : address;
            return `${caller}:${reads(request) ? "read" : "write"}`;
        },
        // The probes are how the orchestrator decides whether to restart this process. Rate-limiting
        // them would turn a busy minute into a restart loop.
        allowList: (request) => request.url.startsWith("/api/health")
    });
}
