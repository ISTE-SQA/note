import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { URL } from "node:url";
import { isOfflineToken } from "../session.js";
import type { LocalStore } from "../store/store.js";
import { carriedBySocket } from "../sync/upstream-calls.js";
import { answerJson, answerNotConfigured, blobPolicy, platformError } from "./answers.js";
import { safetyOffline } from "./blob-safety.js";
import type { OriginContext } from "./context.js";
import { downloadName } from "./download-names.js";
import { answerCopyFirst, answerFromCopy, answerHeldBytes } from "./from-copy.js";
import { copyFirstHeader } from "./headers.js";
import { learnUser, mintedHere, navigable, rememberBearer, sessionAnswer } from "./held-session.js";
import { keepAnswer, revalidating, storeFor } from "./keeping.js";
import { awaitRotation, refreshOutlivesMs, rotatesSession } from "./late-refresh.js";
import { deferIfSend } from "./queued-writes.js";
import { firstByteMs, fromThePlatform, probePath } from "./reachability.js";
import { withTiming } from "./request-timing.js";
import { structureOffline } from "./structure.js";
import { afterUploadsItNames, takeUpload } from "./uploads.js";
import { answerWithoutServer } from "./without-server.js";
import { layoutOffline } from "./workspaces.js";
import {
    bearerOf,
    collect,
    decodedAway,
    hopByHop,
    optIntoEncoding,
    relayedHeaders,
    streamCollecting,
    windowHeaders
} from "./wire.js";

/**
 * One `/api/*` request, end to end (ADR 0002): what this machine answers on its own, in the order
 * it is tried, and otherwise the server — asked with the session's credentials, given a deadline,
 * checked for an impostor, and its answer relayed to the window and kept for next time.
 *
 * A module of its own because this is the proxy's policy, read top to bottom in {@link forward}; the
 * steps it tries in turn each live in the module named after what they answer.
 */

/**
 * Answers one `/api/*` request: out of what this machine holds when that is the whole answer, by
 * this machine when there is nothing to try against, and otherwise by the server — whose answer is
 * passed on, checked for an impostor, and kept for next time. Each step is a function below, in the
 * order it is tried; the order is the policy.
 *
 * `anonymous` is a request let in without the launch secret (`opensWithoutSecret` in `origin.ts`):
 * its credentials were taken off before it got here, it is answered nothing of the copy but bytes
 * whose URL names them for good, and nothing it is answered is kept (L31 of the 2026-12-14 review) —
 * so another process on this machine can neither set the bearer the main process reads with nor
 * write into the copy.
 */
export async function forward(
    ctx: OriginContext,
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    anonymous = false
): Promise<void> {
    const remote = ctx.options.session.serverUrl();
    if (!remote) {
        answerNotConfigured(response);
        return;
    }

    const target = new URL(url.pathname + url.search, remote);
    const headers = upstreamHeaders(ctx, request, url);

    const isWrite = request.method !== "GET" && request.method !== "HEAD";
    const carriesBody = isWrite && bodyPresent(request);
    /*
     * **Path and query, and no rewriting of either.**
     *
     * There used to be a carve-out here: `limit` was stripped from a children listing's key,
     * because the sidebar pages by 200 and three plugin views ask for 500, so the same level
     * was a miss for two callers out of three. It worked and it was a workaround for the shape
     * of the store rather than a fact about the data — and it only ever covered `limit`, never a
     * different order or a title filter, which no key rewriting can reach.
     *
     * Container reads come out of rows now (`store/model.ts`, ADR 0135), where paging, ordering
     * and filtering are `where` clauses over a level the copy holds. What is left keyed by URL is
     * a body whose URL genuinely identifies it — a blob, a plugin's asset — and the listings this
     * store still answers as the model's fallback. The next person to notice that two URLs mean
     * the same thing should reach for the model rather than for a key.
     */
    const path = url.pathname + url.search;
    const held = storeFor(ctx, request, url);
    // A request without the launch secret is answered bytes the copy holds and nothing else of it,
    // and nothing it is answered is kept (L31).
    const store = anonymous ? undefined : held;

    if (await answeredHere(ctx, request, url, response, { path, held, store })) {
        return;
    }

    /*
     * **"Has this changed?", when this machine holds the answer.**
     *
     * A read the copy already holds was fetched whole every time: the shell's second, server-side
     * read behind a copy-first answer (ADR 0135) is exactly that, on every room opened and every
     * level expanded, so the copy saved the window the wait and saved the network nothing. The
     * stored answer's entity tag goes up instead, and a 304 is answered out of the store.
     *
     * **The window's own validator never goes up** where there is a store. It came from the
     * window's HTTP cache, which outlives this copy — a server switch, a second account — and a
     * 304 about something the store does not hold would leave the store without it for good.
     */
    const { heldBefore, revalidate } = revalidating(request, path, store, headers);

    await afterUploadsItNames(ctx, request, url, url.pathname);

    const asked = await askUpstream(ctx, request, url, response, { target, headers, carriesBody, path, store });
    if (!asked) {
        return;
    }
    const { upstream, upstreamMs } = asked;

    /*
     * **An answer is not proof that the server answered.**
     *
     * Every test this proxy made for "is the server there" was whether a request came back, and
     * the thing between this machine and the server is not always a wire. A forwarded port, a
     * dev tunnel, a captive portal and a reverse proxy whose upstream has gone all *reply* when
     * the far end is unreachable — with a 401 of their own — so `fetch` resolves, this code
     * concluded the server was fine, and the window was handed the 401. The copy was never
     * consulted, nothing said the word offline, and the 401 on `/api/auth/refresh` read as a dead
     * session: the app fell back to the sign-in screen while holding a complete local copy of the
     * workspace. Reported as "offline detection is still broken", and it was.
     *
     * So a reply that could only have come from something in between is treated exactly as a
     * refused connection is. {@link fromThePlatform} is the test, and it is deliberately narrow.
     */
    if (!(await fromThePlatform(upstream))) {
        // An impostor's answer is evidence however long it took to arrive: nothing was cut short.
        ctx.reach.failed(url, firstByteMs, new Error(`answered ${upstream.status} by something else`));
        ctx.options.log.info(
            { path, status: upstream.status },
            "something answered for the server; treating it as unreachable"
        );
        await answerWithoutServer(ctx, request, url, response, path, store);
        return;
    }

    if (revalidate && heldBefore && store && upstream.status === 304) {
        await answerUnchanged(ctx, upstream, url, response, path, store, heldBefore, revalidate);
        return;
    }

    await relayUpstream(ctx, upstream, upstreamMs, url, response, path, store, isWrite);
}

/**
 * The steps that answer without asking the server, in the order {@link forward} tries them: bytes
 * whose URL names them (out of `held`, which an anonymous request is still given), the reads the copy
 * answers whole, the answers an old shell asks copy-first, and what is never forwarded. True when
 * answered.
 */
async function answeredHere(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    at: { path: string; held: LocalStore | undefined; store: LocalStore | undefined }
): Promise<boolean> {
    const { path, held, store } = at;
    return (
        (held !== undefined && (await answerHeldBytes(ctx, request, url, response, path, held))) ||
        (await answerFromCopy(ctx, request, url, response, path, store)) ||
        (request.headers[copyFirstHeader] === "1" &&
            (await answerCopyFirst(ctx, request, url, response, path, store))) ||
        (await answerWithoutForwarding(ctx, request, url, response, path, store))
    );
}

/**
 * The headers a forwarded request carries: the window's own, less hop-by-hop ones, the cookie
 * and the host, plus the session's cookie on `/api/auth/*` and the bearer a navigation cannot
 * carry. The if-none-match rewrite is {@link forward}'s, because it depends on the store.
 */
/**
 * Whether this request actually carries a body — not whether its method is allowed one.
 *
 * Every non-GET used to be forwarded as a stream, which undici sends `Transfer-Encoding: chunked`.
 * For a write with a body that is right. For the bodiless ones the shell sends — `POST
 * /api/auth/refresh` above all, and every write whose parameters are in its path — it produces a
 * chunked request with no content type, and a server is entitled to refuse that with 415: a body it
 * is told nothing about. It worked only because the gateways in front buffered the body and
 * re-sent it with `Content-Length: 0`; behind one that streams, the refresh answered 415 for ever,
 * the shell never got a token for the socket, and the app sat on "reconnecting" until a new sign-in.
 *
 * A request with no body is therefore forwarded with no body, which is what the window sent.
 */
function bodyPresent(request: IncomingMessage): boolean {
    if (request.headers["transfer-encoding"] !== undefined) {
        return true;
    }
    const length = Number(request.headers["content-length"] ?? "0");
    return Number.isFinite(length) && length > 0;
}

function upstreamHeaders(ctx: OriginContext, request: IncomingMessage, url: URL): Headers {
    const headers = windowHeaders(request);
    optIntoEncoding(headers);
    rememberBearer(ctx, headers.get("authorization"));
    // The session's own cookie, held here and never given to the page. `/api/auth/*` is the only
    // path that has ever needed it — the server scopes it there — so it is the only path it goes to.
    const cookie = ctx.options.session.refreshCookie();
    if (cookie && url.pathname.startsWith("/api/auth/")) {
        headers.set("cookie", cookie);
    }

    /*
     * The credential a navigation cannot carry, put back.
     *
     * An `<img src>`, an `<a download>` and a `<video>` send cookies and nothing else, which is
     * the whole reason the platform issues the media cookie (ADR 0005) and the download cookie
     * (ADR 0101). Neither can ever reach this page: the class comment above says every
     * `Set-Cookie` is taken here and never passed on, because the session lives in this process.
     *
     * So in the desktop app those requests arrived with no credential at all and were answered
     * 401 — every avatar, every inline image, and the installer link in Settings. Reported as
     * "the rocketchat profile pictures do not load", which is the visible corner of it.
     *
     * The bearer this proxy already holds goes back on, scoped exactly as the server scopes the
     * cookies it replaces: `GET`, under `/api/blobs` or `/api/desktop`, and only when the page
     * did not send a credential of its own. It reaches nothing the cookie would not have, and
     * only for a request that has already proved it came from this window.
     */
    if (ctx.bearer && request.method === "GET" && !headers.has("authorization") && navigable(url)) {
        headers.set("authorization", `Bearer ${ctx.bearer}`);
    }
    return headers;
}

/**
 * What is answered by this machine rather than forwarded: anything carrying a token this process
 * invented, and the writes this machine takes on when there is nothing to send them to. True
 * when answered.
 */
async function answerWithoutForwarding(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    path: string,
    store: LocalStore | undefined
): Promise<boolean> {
    /*
     * **A token this process invented never leaves this machine** (ADR 0002).
     *
     * The window holds one whenever it was let in without a server — offline, or in the moment
     * before the real refresh comes back. Forwarding it would be authenticating with a string we
     * made up: the server answers 401, the shell refreshes and retries, and a second 401 is a
     * `clearSession()` and the sign-in page. A launch that painted instantly would sign the user
     * out for the sin of being quick.
     *
     * So a request carrying one is answered the way it would be with no server at all: out of the
     * copy, or with the 503 that says which of those two things went wrong. That *is* offline, and
     * it lasts exactly as long as the real refresh takes.
     */
    /*
     * **Except the probe, which is the way out of this.**
     *
     * `/api/health` needs no credential — the platform answers it before it looks at one — and it
     * is the only request a settled window makes. Answering it here means an app that started
     * with no server can never find out that there is one: the window holds a placeholder, so
     * every request is answered from the copy, so nothing ever reaches the network, so the
     * placeholder is never traded and the app never dials. Offline for ever, with the server up,
     * and a rail dot that says so. Forwarding this one costs nothing that the rule above is
     * protecting against: a public route cannot answer 401, so there is no refusal to mistake for
     * a dead session.
     */
    /*
     * **The writes as well as the reads.** This branch used to go straight to
     * `answerWithoutServer`, which holds the read paths only, so the three write paths below were
     * never reached with an invented token: a page made or a message sent in a window that had
     * been let in offline was a 503 saying it had been queued, with nothing in the outbox (ADR
     * 0042 not holding). They are run here with the network attempt switched off rather
     * than forwarded, because forwarding is exactly what the rule above forbids.
     */
    const bearer = bearerOf(request);
    if (url.pathname !== probePath && isOfflineToken(bearer)) {
        /*
         * **Only one this process minted, while a session is held** (2026-12-14, M11). Anything else
         * with the prefix is somebody's string: it read the whole copy and queued writes delivered as
         * the account at its next sign-in, after a sign-out included. A 401, not marked offline, so the
         * window does what it does with any refused bearer — refreshes, and is let in again only on a
         * session this machine still holds.
         */
        if (!mintedHere(ctx, bearer!)) {
            answerJson(
                ctx,
                response,
                401,
                platformError("unauthorized", "This app did not issue that session, or it has ended."),
                false
            );
            return true;
        }
        if (
            (await takeUpload(ctx, request, url, response, false)) ||
            (await deferIfSend(ctx, request, url, response, false)) ||
            (await structureOffline(ctx, request, url, response, false)) ||
            (await layoutOffline(ctx, request, url, response, false)) ||
            (await safetyOffline(ctx, request, url, response, false))
        ) {
            return true;
        }
        await answerWithoutServer(ctx, request, url, response, path, store);
        return true;
    }

    // A file, taken here and delivered from here (ADR 0227): the ticket from the server when there
    // is one, the bytes always into the copy and the outbox.
    if (await takeUpload(ctx, request, url, response, true)) {
        return true;
    }

    // A send with nowhere to send it. Written down and answered as accepted, because it has
    // been — by this machine, which will finish the job (ADR 0042).
    const deferred = await deferIfSend(ctx, request, url, response, true);
    if (deferred) {
        return true;
    }

    // Structure with no server (ADR 0042): making, renaming, moving and deleting a container.
    // Same shape as the send above — tried against the network first, and answered here only
    // when there is nothing to try.
    if (await structureOffline(ctx, request, url, response, true)) {
        return true;
    }

    // A saved workspace opened, closed, renamed or refiled with no server (ADR 0008, 0042). Same
    // shape again: the network first, then this machine's own copy plus the queue.
    if (await layoutOffline(ctx, request, url, response, true)) {
        return true;
    }

    // A file marked safe, or unsafe again, with no server (ADR 0042). The same shape once
    // more: the server when there is one, and otherwise the copy's row changed and the call queued.
    if (await safetyOffline(ctx, request, url, response, true)) {
        return true;
    }
    return false;
}

/**
 * The request itself, on the app's socket or over `fetch`, abandoned if no first byte arrives in
 * time. Undefined when it failed, in which case the window has already been answered without the
 * server.
 */
async function askUpstream(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    ask: { target: URL; headers: Headers; carriesBody: boolean; path: string; store: LocalStore | undefined }
): Promise<{ upstream: Response; upstreamMs: number } | undefined> {
    const { target, headers, carriesBody, path, store } = ask;
    let upstream: Response;
    let upstreamMs = 0;
    /*
     * **A request that hangs is the third way to be offline, and the worst.**
     *
     * A refused connection throws and a tunnel with nothing behind it answers — both are covered
     * above. A network that goes while connections are *established* does neither: undici keeps
     * its sockets pooled, so the next request is written into a socket whose peer is no longer
     * there and simply waits, and `fetch` neither resolves nor rejects. Nothing here gave up, so
     * the copy was never consulted and the window sat on a spinner: reported as "the web requests
     * are just stuck in pending state" — a sidebar item that never expands and a chat that only
     * ever says loading. It is the transition that does it, which is why a restart looked healthy:
     * a fresh process has no pooled socket to a dead peer and its first connection fails properly.
     *
     * Aborted on **time to first byte**, not on the whole request, and the difference matters:
     * clearing the timer once the headers are in leaves a 500 MB attachment as long as it needs
     * while still refusing to wait forever for a server that will never speak.
     */
    const giveUp = new AbortController();
    const deadline = ctx.reach.deadlineFor(url);
    // A refresh is given up on by the window at its deadline, and by nobody upstream until much later
    // (`late-refresh.ts`): the server rotates whether or not anyone hears the answer.
    const rotating = rotatesSession(request, url);
    const waiting = setTimeout(() => giveUp.abort(), rotating ? refreshOutlivesMs : deadline);
    const asked = performance.now();
    try {
        /*
         * **A container operation goes on the app's socket** (ADR 0138), and only one that is not:
         * a file, a setting, a sign-in. The body of such a call is a small JSON document and is
         * read whole first, because a frame carries a value and not a stream — and kept, so the
         * same bytes go over `fetch` if the socket declines the call.
         */
        const viaSocket = ctx.options.upstream && carriedBySocket(request.method ?? "GET", url.pathname);
        const held = viaSocket && carriesBody ? await collect(request) : undefined;
        const asking = (async () =>
            (viaSocket
                ? await ctx.options.upstream!(request.method ?? "GET", url, headers, held, giveUp.signal)
                : undefined) ??
            (await fetch(target, {
                method: request.method,
                headers,
                body: held
                    ? new Uint8Array(held)
                    : carriesBody
                      ? (Readable.toWeb(request) as ReadableStream<Uint8Array>)
                      : undefined,
                // Required by undici whenever the body is a stream: we are not waiting for the
                // response before finishing the request.
                ...(carriesBody && !held && { duplex: "half" }),
                redirect: "manual",
                signal: giveUp.signal
            })))();
        upstream = rotating ? await awaitRotation(ctx, asking, deadline, () => clearTimeout(waiting)) : await asking;
        ctx.reach.reached();
        upstreamMs = performance.now() - asked;
    } catch (error) {
        // Noted before anything is answered, because everything below this line is a way of
        // coping with it and none of them is a place a caller would think to look. See
        // `LocalOrigin.seemsOffline` (origin.ts).
        ctx.reach.failed(url, deadline, error);
        await answerWithoutServer(ctx, request, url, response, path, store, error);
        return undefined;
    } finally {
        // A refresh's own timer is cleared when the refresh is over, which may be well after this.
        if (!rotating) {
            clearTimeout(waiting);
        }
    }
    return { upstream, upstreamMs };
}

/** A 304 to the store's own entity tag, answered with the body the store held before asking. */
async function answerUnchanged(
    ctx: OriginContext,
    upstream: Response,
    url: URL,
    response: ServerResponse,
    path: string,
    store: LocalStore,
    heldBefore: NonNullable<ReturnType<LocalStore["get"]>>,
    revalidate: string
): Promise<void> {
    await upstream.body?.cancel();
    store.revalidated(path);
    const unchanged: Record<string, string> = {};
    upstream.headers.forEach((value, name) => {
        if (!hopByHop.has(name) && !decodedAway.has(name) && name !== "set-cookie") {
            unchanged[name] = value;
        }
    });
    response.writeHead(200, {
        // A 304 carries no `content-disposition`, and a download replayed without one is
        // nameless (`downloadName`).
        ...(await downloadName(ctx, url, heldBefore.contentType)),
        ...unchanged,
        "content-type": heldBefore.contentType,
        etag: revalidate,
        ...blobPolicy(path)
    });
    response.end(heldBefore.body);
}

/**
 * An answer's body, piped to the window and **awaited to its last byte**. It used to be
 * `await stream.pipe(response)`, which awaits nothing — `pipe` returns the destination — so the
 * request was over before its body, and a body that broke off mid-way left the window's response
 * open with nobody to end it. Now a broken body rejects, and `handle`'s catch logs it and closes
 * the response; only the window going away first is not an error, since nobody is left to tell.
 */
async function relayBody(
    ctx: OriginContext,
    body: ReadableStream<Uint8Array>,
    response: ServerResponse,
    path: string
): Promise<void> {
    try {
        await pipeline(Readable.fromWeb(body as never), response);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") {
            throw error;
        }
        ctx.options.log.debug({ path }, "the window stopped reading an answer");
    }
}

/**
 * The server's answer, passed on as it arrives — less what must not reach the window — and, when
 * it is worth keeping or tells this machine who is signed in, collected and written down after
 * the last byte.
 */
async function relayUpstream(
    ctx: OriginContext,
    upstream: Response,
    upstreamMs: number,
    url: URL,
    response: ServerResponse,
    path: string,
    store: LocalStore | undefined,
    isWrite: boolean
): Promise<void> {
    const out = relayedHeaders(upstream);
    const setCookie = upstream.headers.getSetCookie?.() ?? [];
    // Not from a 5xx: that is the server failing, and a server that cleared the session cookie on a
    // database error signed this machine out with it (2026-11-27, fixed there too).
    if (setCookie.length > 0 && upstream.status < 500) {
        ctx.options.session.absorbCookies(setCookie);
    }

    // How much of this request was the server's, beside the server's own `app` (`transport.ts`):
    // the window's resource timing reads both, so an exported open can tell this machine's time
    // from the network's from the server's (`open-trace.ts`, 2026-10-15).
    out["server-timing"] = withTiming(out["server-timing"], "upstream", upstreamMs);
    response.writeHead(upstream.status, out);
    if (!upstream.body) {
        response.end();
        return;
    }

    const keeping = store !== undefined && upstream.status === 200 && !isWrite;
    /*
     * Who the session belongs to, taken from the answer that just proved it.
     *
     * Read in passing rather than kept: `storeFor` refuses `/api/auth/*` and must go on refusing
     * it — a stored *response* replayed later would be this machine deciding who is signed in.
     * What is taken is the user out of the body, into the session file beside the refresh token
     * that the same response set, so that a launch with no server has somebody to be
     * (`answerRefreshOffline`, held-session.ts).
     */
    const learning = upstream.status === 200 && sessionAnswer(url);
    // A blob's flag, changed, used to be read in passing here as well; it has a path of its own
    // now, which reads the answer the same way ({@link safetyOffline}).
    if (!keeping && !learning) {
        await relayBody(ctx, upstream.body, response, path);
        return;
    }

    // Streamed *and* collected, up to the point where collecting stops being reasonable. The
    // client is never made to wait for the store: the bytes go out as they arrive and what was
    // gathered is written after the last one.
    const body = await streamCollecting(upstream.body as unknown as AsyncIterable<Uint8Array>, response);
    if (!body) {
        return;
    }
    const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
    if (learning) {
        learnUser(ctx, body);
    }
    if (keeping && store) {
        keepAnswer(ctx, store, path, upstream, contentType, body);
    }
}
