import { URL } from "node:url";
import type { WarmedResponse } from "../origin.js";
import type { LocalStore } from "../store/store.js";
import type { OriginContext } from "./context.js";
import { keepAnswer } from "./keeping.js";
import { pluginRpcMs, pluginRpcPath } from "./reachability.js";
import { optIntoEncoding, storableBytes } from "./wire.js";

/**
 * The copy's own reads (ADR 0041's walk): one `GET` asked of the server with the session's bearer,
 * revalidated against what is held, paced by the rate-limit budget the answer carries, and kept —
 * or, for a peek, not.
 *
 * A module of its own because nobody is waiting on these: their deadlines are on silence rather
 * than on a person's patience, and they refuse a body too big to keep before it is in memory, where
 * the window's requests stream it past.
 */

/**
 * How long the **copy's own** requests may wait for the server to begin answering.
 *
 * Not `firstByteMs` (reachability.ts), which is about a person waiting on a window. Nobody waits on these, and they
 * are the heaviest reads the platform serves: a hundred containers' text projections — each a plugin
 * composing a mail or a chat room — a hundred documents exported up to an 8 MB budget, a thousand rows
 * of the ACL-scoped first copy. Ten seconds for those, and **including the body**, is what ended first
 * copies over a VPN with "The operation was aborted due to timeout": an 8 MB answer needs more than
 * 800 KB/s to arrive inside it. And the impatient two seconds a window earns after a failure does not
 * apply either, because it is a promise about what a person will sit through.
 */
const walkFirstByteMs = 60_000;
/** And how long an answer that has begun may go silent between two pieces of its body. */
const walkBodyIdleMs = 30_000;

/**
 * One `GET` for the walk, kept when `keep` says so. `undefined` when there is nothing to ask with
 * or nowhere to ask — no bearer yet, no server, or a policy that keeps nothing.
 */
export async function fetchUpstream(
    ctx: OriginContext,
    path: string,
    keep: boolean
): Promise<WarmedResponse | undefined> {
    const store = ctx.options.store;
    const remote = ctx.options.session.serverUrl();
    const bearer = ctx.bearer;
    if (!store || !remote || !bearer || ctx.options.session.policy().mode === "nothing") {
        return undefined;
    }
    // The backfill's own deadline. It runs on a timer and nobody is watching it, which is exactly
    // why a hung request here is worth refusing: a walk that stops on one socket stops for good.
    // On the first byte and then on silence, never on the whole body — see `walkFirstByteMs`.
    const target = new URL(path, remote);
    const deadline = new AbortController();
    let timer = setTimeout(
        () => deadline.abort(new DOMException("The server did not begin answering in time", "TimeoutError")),
        pluginRpcPath.test(target.pathname) ? pluginRpcMs : walkFirstByteMs
    );
    const quiet = (): void => {
        clearTimeout(timer);
        timer = setTimeout(
            () => deadline.abort(new DOMException("The server stopped sending the answer", "TimeoutError")),
            walkBodyIdleMs
        );
    };
    try {
        return await readUpstream(ctx, store, path, target, bearer, keep, deadline.signal, quiet);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * One read for the walk: revalidated against what the store holds, refused past the 64 MB
 * ceiling before the bytes are in memory, and kept when `keep` says so. `quiet` is called on
 * every sign of life, because the caller's deadline is on silence.
 */
async function readUpstream(
    ctx: OriginContext,
    store: LocalStore,
    path: string,
    target: URL,
    bearer: string,
    keep: boolean,
    signal: AbortSignal,
    quiet: () => void
): Promise<WarmedResponse | undefined> {
    const headers = new Headers({ authorization: `Bearer ${bearer}`, accept: "*/*" });
    optIntoEncoding(headers);
    // The walk re-reads what it holds on every pass; asked as "has this changed?", an unchanged
    // level or text is a 304 of a few hundred bytes. See the same thing in `forward`.
    const held = keep ? store.get(path, { touch: false }) : undefined;
    const revalidate = held?.status === 200 ? held.etag : undefined;
    if (revalidate) {
        headers.set("if-none-match", revalidate);
    }
    /*
     * **On the app's socket when it carries this read** (ADR 0138), and fetched when it does not —
     * a file's bytes, a plugin's code, a setting — or when the socket is somebody else's. The
     * answer comes back as the `Response` a fetch would have given, with the ETag and the
     * `x-ratelimit-*` budget the walk paces itself by, so nothing below knows which it was. Each
     * piece of a large answer is `quiet()`: the deadline is on silence, as it is for a body.
     */
    const upstream =
        (await ctx.options.upstream?.("GET", target, headers, undefined, signal, quiet)) ??
        (await fetch(target, { headers, redirect: "manual", signal }));
    quiet();
    if (held && revalidate && upstream.status === 304) {
        await upstream.body?.cancel();
        store.revalidated(path);
        ctx.reach.reached();
        ctx.options.projection?.absorb(held.contentType, held.body, path);
        return { status: 200, body: held.body };
    }
    ctx.reach.reached();
    // What the server says is left of this caller's budget, so a walk can spend it rather than
    // guess at it. `@fastify/rate-limit` sends these on every answer, including the 429.
    const rate = rateBudget(upstream.headers);
    if (upstream.status !== 200) {
        return { status: upstream.status, body: Buffer.from(await upstream.arrayBuffer()), ...(rate && { rate }) };
    }

    const body = await storableBody(ctx, upstream, path, quiet);
    if (body === undefined) {
        return { status: 200, body: Buffer.alloc(0), ...(rate && { rate }) };
    }
    const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
    if (keep) {
        keepAnswer(ctx, store, path, upstream, contentType, body);
    }
    return { status: 200, body, ...(rate && { rate }) };
}

/**
 * A 200's body, read whole while `quiet` hears each piece. Undefined, logged, once it is past what
 * the copy can store (`storableBytes`).
 */
async function storableBody(
    ctx: OriginContext,
    upstream: Response,
    path: string,
    quiet: () => void
): Promise<Buffer | undefined> {
    /*
     * The 64 MB ceiling, applied **before** the bytes are in memory rather than after.
     *
     * On the request path a body too big to keep is still streamed to the window, so collecting
     * it and finding out is free — the bytes were passing through anyway. Here nobody is waiting
     * for them: a body this size cannot be stored, so downloading it is bandwidth spent to throw
     * it away, and `arrayBuffer()` on a two-gigabyte video would do that inside the main process.
     * A declared length is refused outright; an undeclared one is cut off the moment it passes
     * the line.
     */
    const declared = Number(upstream.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > storableBytes) {
        await upstream.body?.cancel();
        ctx.options.log.debug({ path, declared }, "too big for the local copy; left on the server");
        return undefined;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    // The same cast the streaming path above uses: a `ReadableStream` is async-iterable in Node
    // and has been for years, and the DOM lib this project compiles against does not say so.
    const incoming = (upstream.body ?? []) as unknown as AsyncIterable<Uint8Array>;
    for await (const chunk of incoming) {
        quiet();
        total += chunk.length;
        if (total > storableBytes) {
            ctx.options.log.debug({ path }, "too big for the local copy; left on the server");
            return undefined;
        }
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}

/** The `x-ratelimit-*` budget an answer carries, or undefined unless all three are numbers. */
function rateBudget(headers: Headers): { limit: number; remaining: number; resetSeconds: number } | undefined {
    const budget = {
        limit: Number(headers.get("x-ratelimit-limit")),
        remaining: Number(headers.get("x-ratelimit-remaining")),
        resetSeconds: Number(headers.get("x-ratelimit-reset"))
    };
    return Object.values(budget).every((value) => Number.isFinite(value)) ? budget : undefined;
}
