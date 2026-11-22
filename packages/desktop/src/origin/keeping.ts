import type { IncomingMessage } from "node:http";
import type { URL } from "node:url";
import type { LocalStore } from "../store/store.js";
import type { OriginContext } from "./context.js";

/**
 * What the copy keeps of the answers passing through (ADR 0002, 0041): which requests may be kept at
 * all, a 200 written down with its entity tag and handed to the projection, and the stored answer a
 * read goes up with as "has this changed?".
 *
 * A module of its own because the window's requests and the walk's own reads keep answers the same
 * way, and the store being keyed by `pathname + search` is a rule both must follow to the letter.
 */

/**
 * Whether this request may be kept, and where.
 *
 * Three things are never kept, and each for its own reason: anything but a `GET`, because a write
 * is not an answer; `/api/auth/*`, because a session is the one thing a copy must not outlive; and
 * anything at all when the user has asked for no local copy.
 */
export function storeFor(ctx: OriginContext, request: IncomingMessage, url: URL): LocalStore | undefined {
    if (!ctx.options.store || request.method !== "GET") {
        return undefined;
    }
    if (url.pathname.startsWith("/api/auth/")) {
        return undefined;
    }
    return ctx.options.session.policy().mode === "nothing" ? undefined : ctx.options.store;
}

/**
 * A 200 the server just gave, kept under `path` with its entity tag and handed to the projection;
 * the write is off this thread and its failure only logged.
 */
export function keepAnswer(
    ctx: OriginContext,
    store: LocalStore,
    path: string,
    upstream: Response,
    contentType: string,
    body: Buffer
): void {
    // Off this thread when it is large (`LocalStore.putAsync`): the window already has these
    // bytes, and the copy having them a few milliseconds later changes nothing it can see.
    store
        .putAsync(path, {
            status: upstream.status,
            contentType,
            body,
            etag: upstream.headers.get("etag") ?? undefined
        })
        .catch((error: unknown) => {
            ctx.options.log.warn({ err: error, path }, "could not keep a response");
        });
    // And into the projection, from the same bytes rather than by reading the row back: the
    // store seals what it keeps, and this would otherwise unseal every response it just wrote.
    ctx.options.projection?.absorb(contentType, body, path);
}

/**
 * What a read the copy holds goes up with: the stored answer, and its entity tag as the only
 * `if-none-match` (the window's own is dropped wherever there is a store). Rewrites `headers`.
 */
export function revalidating(
    request: IncomingMessage,
    path: string,
    store: LocalStore | undefined,
    headers: Headers
): { heldBefore: ReturnType<LocalStore["get"]>; revalidate: string | undefined } {
    // The answer itself and not only its tag, read before asking: a 304 then always has something to
    // answer with, whatever the store evicts or fails to open while the question is out.
    const heldBefore = store && request.method === "GET" ? store.get(path, { touch: false }) : undefined;
    const revalidate = heldBefore?.status === 200 ? heldBefore.etag : undefined;
    if (store) {
        headers.delete("if-none-match");
        if (revalidate) {
            headers.set("if-none-match", revalidate);
        }
    }
    return { heldBefore, revalidate };
}
