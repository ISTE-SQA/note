import type { ErrorCode } from "@note/protocol";

/**
 * The one error type this package throws, shaped like the browser client's `ApiRequestError` so that
 * code moved between the two halves keeps switching on `code` rather than on message text.
 *
 * `"network"` and `"timeout"` are local additions: the platform can only name failures it managed to
 * answer, and a service that cannot reach the platform at all still needs a code to branch on. Both
 * carry `status: 0`, which is how a caller tells "no answer" from "answered 500".
 */
export class PluginApiError extends Error {
    constructor(
        readonly code: ErrorCode | "network" | "timeout",
        message: string,
        readonly status: number,
        readonly details?: Record<string, string>
    ) {
        super(message);
        this.name = "PluginApiError";
    }

    /**
     * True when asking again could plausibly produce a different answer. 4xx means the request itself
     * is wrong — a 403 will not become a 200 by repeating it — with two deliberate exceptions that
     * exist precisely to be retried: 408 (the server gave up waiting) and 429 (rate limited, and the
     * status that carries `Retry-After` most often).
     */
    get retryable(): boolean {
        return isRetryableStatus(this.status);
    }
}

/** Whether a failed request is worth retrying: no answer at all, a server error, a timeout or a rate limit. */
export function isRetryableStatus(status: number): boolean {
    // Status 0 is our own marker for "the request never got an answer", which is the retryable case.
    return status === 0 || status >= 500 || status === 408 || status === 429;
}
