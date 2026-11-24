import { isSocketOp, match, paramsOf, type SocketRate } from "@note/protocol";
import type { SyncGateway } from "./gateway.js";
import { UpstreamRefusal, type UpstreamAnswer } from "./gateway/calls.js";

/**
 * Sends an HTTP-shaped call to the server as a container operation on the app's socket (ADR 0138), and
 * hands back what `fetch` would have: a `Response`.
 *
 * **The window keeps speaking HTTP to this machine, and only the network leg changes.** A window's
 * `/api` request ends at the local origin on loopback, which is what lets the copy answer it, the
 * outbox keep it, and `store/offline.ts` decide what each route means with no server (ADR 0042, 0107).
 * None of that moves. What moves is the request the origin makes when it has to ask the server: for a
 * container operation it is no longer a `fetch` of its own but a frame on the socket the app already
 * holds — so in the desktop and Android app, as in a browser, nothing a person does to a container
 * crosses the network as HTTP.
 *
 * Answers `undefined` when the call is not one the socket carries — a file's bytes, a setting, a
 * sign-in — or when there is no socket to send it on, and the caller then makes the `fetch` it always
 * made. A failure to reach the server throws, as `fetch` throws, so the caller's offline path is the
 * one it already has.
 *
 * The `Response` carries what the walk reads off an HTTP one: `etag`, and the account's budget as
 * `x-ratelimit-limit`, `x-ratelimit-remaining` and `x-ratelimit-reset`. `progress` is called as each
 * piece of a large answer arrives, which is the socket's form of a body still streaming.
 */
export type UpstreamCaller = (
    method: string,
    url: URL,
    headers: Headers,
    body: Uint8Array | undefined,
    signal: AbortSignal,
    progress?: () => void
) => Promise<Response | undefined>;

/** Whether `method` and `path` name an operation the socket carries — decided before a body is read. */
export function carriedBySocket(method: string, pathname: string): boolean {
    const route = match(method, pathname);
    return route !== undefined && isSocketOp(route);
}

/** The status an `error` frame stands for: what the identical HTTP call would have answered. */
function statusOfRefusal(code: string): number {
    switch (code) {
        case "bad_request":
            return 400;
        case "unauthorized":
            return 401;
        case "forbidden":
            return 403;
        case "rate_limited":
            return 429;
        default:
            return 503;
    }
}

/** The account a bearer token names, read without verifying it — the server verifies. */
function accountOf(token: string | undefined | null): string | undefined {
    const payload = token?.replace(/^Bearer\s+/i, "").split(".")[1];
    if (!payload) {
        return undefined;
    }
    try {
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { sub?: unknown };
        return typeof claims.sub === "string" ? claims.sub : undefined;
    } catch {
        return undefined;
    }
}

/** The budget as the headers `@fastify/rate-limit` sends with every HTTP answer. */
function rateHeaders(headers: Headers, rate: SocketRate | undefined): Headers {
    if (rate) {
        headers.set("x-ratelimit-limit", String(rate.limit));
        headers.set("x-ratelimit-remaining", String(rate.remaining));
        headers.set("x-ratelimit-reset", String(rate.resetSeconds));
    }
    return headers;
}

/** A status that carries no body; `new Response` refuses one with a body. */
function bodiless(status: number): boolean {
    return status === 204 || status === 304 || (status >= 100 && status < 200);
}

/** A URL's query string as the plain record a socket call carries. */
function queryOf(url: URL): Record<string, string> {
    const query: Record<string, string> = {};
    for (const [key, value] of url.searchParams) {
        query[key] = value;
    }
    return query;
}

/** The socket's answer as the `Response` the route would have sent: status, body, `etag` and budget. */
function responseOf(answer: UpstreamAnswer): Response {
    const answered = rateHeaders(new Headers(), answer.rate);
    if (answer.etag) {
        answered.set("etag", answer.etag);
    }
    if (answer.text !== undefined && !bodiless(answer.status)) {
        answered.set("content-type", "application/json; charset=utf-8");
    }
    return new Response(bodiless(answer.status) ? null : (answer.text ?? null), {
        status: answer.status,
        headers: answered
    });
}

/** A refusal from the server as the route's own error answer: its status, `{ error }` body and budget. */
function refusalResponse(error: UpstreamRefusal): Response {
    return new Response(JSON.stringify({ error: { code: error.code, message: error.message } }), {
        status: statusOfRefusal(error.code),
        headers: rateHeaders(new Headers({ "content-type": "application/json; charset=utf-8" }), error.rate)
    });
}

/**
 * An {@link UpstreamCaller} that sends a container operation over the gateway's socket (ADR 0138),
 * or answers undefined so the caller uses `fetch` instead.
 */
export function socketCaller(gateway: () => SyncGateway | undefined): UpstreamCaller {
    return async (method, url, headers, body, signal, progress) => {
        const socket = gateway();
        const route = match(method, url.pathname);
        if (!socket || route === undefined || !isSocketOp(route)) {
            return undefined;
        }
        /*
         * **Only a welcomed socket carries a call; until then it is fetched** — unless the socket is
         * held down on purpose (ADR 0211), when the call fails at once and the copy answers.
         *
         * A socket that is not up is not the same as no network. Back from the background the Android
         * app's socket is dead, on a backoff, or saying hello with the access token a window offered
         * before the phone slept, which the server refuses — while HTTP, with the window's fresh
         * bearer, reaches the server at once. Failing the call there answered a tapped notification's
         * container from a copy that had not been sent it yet, and the shell said it was "no longer
         * available" (2026-11-24). A fetch that comes back also tells the gateway to dial now.
         */
        if (!socket.online && !socket.heldDown) {
            return undefined;
        }
        /*
         * **The socket acts as the account that said hello on it**, and a call carries its own bearer.
         * Within one installation those are the same person — a second account swaps the copy and the
         * windows with it — but the rule a server would apply per request is applied here per call:
         * a call for somebody else is sent as itself, over HTTP.
         */
        const asked = accountOf(headers.get("authorization"));
        if (!asked || asked !== accountOf(socket.token)) {
            return undefined;
        }
        let parsed: unknown;
        if (body && body.length > 0) {
            try {
                parsed = JSON.parse(Buffer.from(body).toString("utf8"));
            } catch {
                return undefined;
            }
        }
        const query = queryOf(url);

        try {
            const answer = await socket.request(
                {
                    op: route,
                    params: paramsOf(route, url.pathname),
                    ...(Object.keys(query).length > 0 && { query }),
                    ...(parsed !== undefined && { body: parsed }),
                    ifNoneMatch: headers.get("if-none-match") ?? undefined,
                    idempotencyKey: headers.get("idempotency-key") ?? undefined
                },
                signal,
                progress
            );
            return responseOf(answer);
        } catch (error) {
            if (error instanceof UpstreamRefusal) {
                // Nothing ran, and the server said why. Answered as the route would have answered it,
                // so the window reads the same status and the same body either way.
                return refusalResponse(error);
            }
            throw error;
        }
    };
}
