import { AppError } from "../http/errors.js";

/**
 * Every byte the platform pulls from a plugin origin comes through here. A plugin origin is
 * administrator-supplied but not trusted: it may hang, it may answer with a gigabyte, and it may try
 * to redirect us somewhere we would never have chosen to go. All three are handled once, in one
 * place, rather than at each call site.
 */

/** The shape of the global `fetch`. Injected so the registry can be tested without a network. */
export type FetchLike = typeof fetch;

export interface FetchedResource {
    status: number;
    /** Lowercased, without parameters (`text/css`, not `text/css; charset=utf-8`). */
    contentType: string | undefined;
    body: Uint8Array;
}

export interface FetchLimits {
    timeoutMs: number;
    maxBytes: number;
}

/**
 * Fetches a URL with a hard deadline and a hard size cap.
 *
 * Redirects are an error rather than followed: the response is either handed to the browser or parsed
 * as a manifest, and in both cases "the origin the administrator installed" must be the origin that
 * answered. Following a redirect would let a plugin origin point the platform at a link-local metadata
 * service and have the result proxied back out — an SSRF with the platform as the confused deputy.
 */
export async function fetchCapped(fetchImpl: FetchLike, url: string, limits: FetchLimits): Promise<FetchedResource> {
    let response: Response;
    try {
        response = await fetchImpl(url, {
            redirect: "error",
            headers: { accept: "*/*" },
            // Covers the body stream too, not just the headers: an origin that dribbles bytes forever
            // is exactly as bad as one that never answers.
            signal: AbortSignal.timeout(limits.timeoutMs)
        });
    } catch (error) {
        throw new AppError("internal", "The plugin origin could not be reached", { cause: error });
    }

    const body = await readCapped(response, limits.maxBytes);
    const raw = response.headers.get("content-type");
    return {
        status: response.status,
        contentType: raw ? raw.split(";")[0]!.trim().toLowerCase() : undefined,
        body
    };
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
    if (!response.body) {
        return new Uint8Array(0);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            total += value.length;
            if (total > maxBytes) {
                // Cancelling closes the socket; without it the origin keeps sending into a void.
                await reader.cancel();
                throw new AppError("payload_too_large", "The plugin origin returned too much data");
            }
            chunks.push(value);
        }
    } catch (error) {
        if (error instanceof AppError) {
            throw error;
        }
        throw new AppError("internal", "The plugin origin closed the connection", { cause: error });
    }

    const result = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
    }
    return result;
}
