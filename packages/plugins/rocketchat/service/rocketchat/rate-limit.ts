/**
 * The client side of RocketChat's per-endpoint rate limiter: when each endpoint may be called again,
 * and the wrapper that waits for it.
 *
 * A module of its own because it is state shared by every source and by the sign-in, which is the
 * one call that cannot go through an authenticated request, and because nothing in it knows what is
 * being asked — only when.
 */

/**
 * One call, **waiting out RocketChat's rate limiter rather than failing on it** (ADR 0069).
 *
 * RocketChat limits every REST endpoint per account, and out of the box that is ten calls a minute
 * each. A mirror pass asks `chat.syncMessages` once per opened room, so an account with a dozen rooms
 * open hit a 429 in the middle of every pass — and since sending a message ran a pass to read itself
 * back, sending failed too, having already sent. The server says when the window reopens
 * (`X-RateLimit-Reset`); this waits for it, and waits *before* a call it already knows would be
 * refused (`X-RateLimit-Remaining: 0`) rather than spending one to find out.
 *
 * Bounded twice: no single wait is longer than a minute, and a 429 is retried twice, so a server that
 * keeps refusing surfaces as the error it is.
 *
 * It is a free function and not a method because `authenticate` needs it too, and `authenticate` is
 * the one call that cannot go through `request` — `request` starts by awaiting it.
 */
export async function limited(key: string, call: () => Promise<Response>): Promise<Response> {
    for (let attempt = 0; ; attempt += 1) {
        await untilAllowed(key);
        const response = await call();
        noteLimit(key, response);
        if (response.status !== 429 || attempt >= maxRateLimitRetries) {
            return response;
        }
        await response.body?.cancel();
    }
}

/** How often one call is retried after a 429, and the longest one wait may be. */
const maxRateLimitRetries = 2;
const maxRateLimitWaitMs = 60_000;
/** A 429 that does not say when to come back is given this long. */
const unannouncedLimitMs = 5_000;

/**
 * When each endpoint may be called again, keyed by server, account and endpoint — which is how
 * RocketChat counts. Module-wide rather than per source, because a source lives for one pass or one
 * action and the limiter on the other end remembers all of them.
 */
const allowedAt = new Map<string, number>();

async function untilAllowed(key: string): Promise<void> {
    const at = allowedAt.get(key);
    if (at === undefined) {
        return;
    }
    const wait = at - Date.now();
    if (wait > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(wait, maxRateLimitWaitMs)));
    }
    if (allowedAt.get(key) === at) {
        allowedAt.delete(key);
    }
}

/**
 * Reads RocketChat's rate-limit headers off an answer.
 *
 * `X-RateLimit-Reset` is a point in time in milliseconds on the servers measured; seconds since the
 * epoch and seconds from now are read as well, because a proxy in front of one may rewrite it into
 * either, and misreading one as the other is a wait of fifty years or of nothing.
 */
function noteLimit(key: string, response: Response): void {
    const limited = response.status === 429 || response.headers.get("x-ratelimit-remaining") === "0";
    if (!limited) {
        return;
    }
    const raw = Number(response.headers.get("x-ratelimit-reset") ?? response.headers.get("retry-after"));
    const now = Date.now();
    let at = now + unannouncedLimitMs;
    if (Number.isFinite(raw) && raw > 0) {
        at = raw > 1e12 ? raw : raw > 1e9 ? raw * 1000 : now + raw * 1000;
    }
    allowedAt.set(key, Math.min(Math.max(at, now), now + maxRateLimitWaitMs));
}
