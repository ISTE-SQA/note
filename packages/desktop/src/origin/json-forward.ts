import type { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import type { OriginContext } from "./context.js";
import { optIntoEncoding, pipeJson, windowHeaders } from "./wire.js";

/**
 * The forward for a request whose body this proxy has already read — an upload ticket, a plugin
 * call, a structural change, a workspace's or a file's patch — on the app's socket or over `fetch`,
 * with the same deadline and the same record of the outcome as the ordinary path.
 *
 * A module of its own because every write this machine may take on with no server reads its body
 * first, so that the body is still there when the server turns out not to be, and they all ask the
 * server the same way.
 */

/** The ordinary forward, for a body this proxy has already read. */
export async function forwardJson(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    body: Buffer,
    server: string,
    method = "POST"
): Promise<Response> {
    const headers = windowHeaders(request);
    optIntoEncoding(headers);
    // Both outcomes are recorded, because the paths that come through here — a structural change,
    // a deferrable send — return before the ordinary proxy is reached. A session spent creating
    // containers offline would otherwise leave `seemsOffline` reporting nothing was ever tried.
    //
    // And the same deadline as the ordinary path — `deadlineFor`, not a number of its own, which
    // is the part that was wrong. Every plugin call goes through here, including the ones nobody
    // is deferring: a RocketChat channel is a `POST …/rpc`, so a window that already knew it was
    // offline still spent the full patient ten seconds on each one before saying so. Reported as
    // "every loading rocketchat channel takes 10s or so", and it was this line.
    const deadline = ctx.reach.deadlineFor(url);
    try {
        const signal = AbortSignal.timeout(deadline);
        // On the app's socket when it carries the call (ADR 0138) — a structural change and a plugin
        // call both are — and over `fetch` otherwise.
        const answer =
            (await ctx.options.upstream?.(method, url, headers, body.length > 0 ? body : undefined, signal)) ??
            (await fetch(new URL(url.pathname + url.search, server), {
                method,
                headers,
                // A `Buffer` is a `Uint8Array`, which is what `fetch` will take; the type it is
                // declared as here is Node's, and the two disagree only on paper.
                ...(body.length > 0 && { body: new Uint8Array(body) }),
                redirect: "manual",
                signal
            }));
        ctx.reach.reached();
        return answer;
    } catch (error) {
        ctx.reach.failed(url, deadline, error);
        throw error;
    }
}

/**
 * A body already read, forwarded to `server` as `method` (POST unless given) and its answer piped
 * back. False when the server could not be reached, so the caller answers from what this machine has.
 */
export async function pipedFromServer(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    ask: { body: Buffer; server: string; method?: string }
): Promise<boolean> {
    try {
        const forwarded = await forwardJson(ctx, request, url, ask.body, ask.server, ask.method);
        await pipeJson(forwarded, response);
        return true;
    } catch {
        // Answered by the caller, from what this machine has.
    }
    return false;
}
