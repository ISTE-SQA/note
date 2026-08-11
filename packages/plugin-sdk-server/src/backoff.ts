/**
 * Backoff shared by the REST client and the event stream, so the two halves of a service cannot drift
 * into different reconnection behaviour.
 *
 * The jitter is the point, not a detail: a platform restart drops every plugin service at the same
 * millisecond, and without jitter they would all come back at the same millisecond too and knock it
 * over again. Equal jitter (half fixed, half random) matches the browser client's `Connection`.
 */
export interface BackoffOptions {
    /** Delay before the second attempt; doubles from there. */
    baseDelayMs: number;
    /** Ceiling for the exponential part, before jitter. */
    maxDelayMs: number;
}

export const defaultBackoff: BackoffOptions = {
    baseDelayMs: 250,
    maxDelayMs: 30_000
};

/** `attempt` is 1-based and counts attempts already made, so the first retry passes 1. */
export function backoffDelay(attempt: number, options: BackoffOptions, random: () => number = Math.random): number {
    const capped = Math.min(options.baseDelayMs * 2 ** Math.max(attempt - 1, 0), options.maxDelayMs);
    return capped / 2 + random() * (capped / 2);
}

/**
 * Resolves after `ms`, or as soon as `signal` aborts — an abort during backoff should not have to
 * wait the backoff out. Callers re-check the signal afterwards and decide what an early wake means.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        const finish = (): void => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", finish);
            resolve();
        };
        const timer = setTimeout(finish, ms);
        signal?.addEventListener("abort", finish, { once: true });
    });
}

/**
 * `Retry-After` is either a delay in seconds or an HTTP date. Anything else — and any date in the
 * past — is treated as absent rather than as zero, so a malformed header cannot turn backoff into a
 * hot loop.
 */
export function parseRetryAfter(header: string | null, now: number = Date.now()): number | undefined {
    if (!header) {
        return undefined;
    }
    const trimmed = header.trim();
    if (/^\d+$/.test(trimmed)) {
        return Number(trimmed) * 1000;
    }
    const date = Date.parse(trimmed);
    if (Number.isNaN(date)) {
        return undefined;
    }
    return Math.max(date - now, 0);
}
