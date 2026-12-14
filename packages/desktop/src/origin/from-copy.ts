import type { IncomingMessage, ServerResponse } from "node:http";
import type { URL } from "node:url";
import { isContentHashed, launchReads, match, type RouteName } from "@note/protocol";
import type { LocalStore } from "../store/store.js";
import { answerFromStore } from "./answers.js";
import type { OriginContext } from "./context.js";
import { downloadName, withoutDownload } from "./download-names.js";
import { copyFirstHeader } from "./headers.js";
import { answerRefreshOffline, carriesThisSession } from "./held-session.js";
import { answerBatched, answerFromModel, sourceStillHeld } from "./model-reads.js";
import { answerWaitingUpload } from "./uploads.js";
import { rangeOf } from "./wire.js";

/**
 * The copy ahead of the server, while there is one (ADR 0002, 0135): bytes whose URL names them for
 * good, the reads the copy can answer whole, and the early answers a shell from before ADR 0135
 * asks for with {@link copyFirstHeader}.
 *
 * A module of its own because these are the steps tried *before* the network, each deciding whether
 * this machine's answer is the answer — and so the tables of which reads qualify live with them.
 */

/**
 * The reads {@link copyFirstHeader} may be answered for: what the sidebar and a lookup ask (ADR
 * 0135), plus the two a plugin view drawing a list of mirrored text asks (ADR 0135) — a RocketChat
 * transcript is a level of children and then the bodies of everything on it.
 */
const copyFirstRoutes = new Set<RouteName>([
    "container",
    "containerRoots",
    "containerChildren",
    "containerBatch",
    "containerContent",
    "containerContents"
]);

/**
 * The launch reads' paths (ADR 0135), which the copy answers once and the gateway keeps level. Exact
 * paths rather than routes: `/api/container-types?parentType=…` is the same route and a different
 * question, and one nobody refreshes.
 */
const launchReadPaths = new Set<string>(Object.values(launchReads));

/**
 * The reads answered early out of the **response cache** rather than from rows (ADR 0002).
 *
 * Every one of them is a route whose URL is the whole question — no ids in a query string, nothing
 * assembled at render time — so the body the last online launch stored under that URL answers the
 * same question the shell is asking now. `store/offline.ts` already classifies all of them `copy` for
 * the offline case; this is the same answer, given while the server is there and asked again behind.
 *
 * They are what stands between a window that is drawn and one that is a skeleton: no pane can mount
 * without the plugin registry, and the pane area is a skeleton until the workspaces land.
 */
const storedCopyFirstRoutes = new Set<RouteName>([
    "pluginRuntime",
    "viewGroups",
    "containerTypes",
    "containerShares",
    "notifications",
    "notificationMutes"
]);

/**
 * A plugin asset the platform has marked content-hashed. Its name cannot describe two different
 * files, so a stored copy is as good as a fetched one and better than a round trip.
 *
 * The platform's own rule, not a copy of it. This used to be `-[0-9a-f]{8,}\.` — hex — and Vite's
 * hashes are base64url (`index-of8ghswA.js`), so 1182 of the 1193 first-party plugin files went to the
 * server on every load of an installed app that held every one of them.
 */
function immutableAsset(url: URL): boolean {
    return /^\/api\/plugins\/[^/]+\/assets\//.test(url.pathname) && isContentHashed(url.pathname);
}

/**
 * A blob's bytes, which are the same bytes for ever (ADR 0005, ADR 0002).
 *
 * The id names a sha256 and the platform deduplicates by it, so "the content of blob X" is a question
 * with one answer for the life of the instance. What can change is whether this reader may still have
 * it — which is exactly the staleness the copy already accepts everywhere else, on a machine that is
 * holding the bytes on its own disk either way.
 *
 * The blob's **row** is not this: `safety` is a decision a person makes later, so it is a read
 * like any other and is asked of the server while there is one.
 */
function immutableBlob(url: URL): boolean {
    return /^\/api\/blobs\/[^/]+\/content$/.test(url.pathname);
}

/**
 * Bytes whose URL names them for good — an upload still on this machine, a content-hashed plugin
 * asset, a content-addressed blob — answered out of the copy whether or not there is a network.
 * True when answered.
 */
export async function answerHeldBytes(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    path: string,
    store: LocalStore
): Promise<boolean> {
    // A content-hashed plugin asset cannot have changed, so the cached copy is the answer whether
    // or not there is a network — the same rule `packages/client/public/sw.js` follows, and the
    // reason a plugin bundle is not re-fetched on every launch.
    //
    // **A blob's bytes are the same kind of thing** (ADR 0002). A blob is content-addressed — its
    // id names a sha256, and the platform deduplicates by it — so the bytes behind an id cannot
    // become different bytes. They were fetched over the network on every launch anyway, which is
    // every face in a chat rail and every picture in a document waiting for a round trip to be
    // told what this machine is holding. An `<img src>` cannot carry a header, so there is nothing
    // for the shell to ask for here: this is the answer whenever the copy has it.
    if (await answerWaitingUpload(ctx, request, url, response, store)) {
        return true;
    }
    if (immutableAsset(url)) {
        const held = store.get(path);
        if (held) {
            answerFromStore(ctx, path, response, held);
            return true;
        }
    }
    if (immutableBlob(url)) {
        // Opened and decompressed off this thread when it is large: this is the read that serves
        // a PDF or a photo, and doing it here held every window while it happened.
        // A save asks with `&download=1`, which the copy is not keyed by: the picture or PDF the window
        // drew was stored under the plain URL, and without this the image viewer's Download button
        // fetched every file it showed over the network a second time. The offline path already
        // did this (`answerDownloadFromPlain`); ahead of the network is where it matters.
        const plain = withoutDownload(url);
        const held = (await store.getAsync(path)) ?? (plain ? await store.getAsync(plain) : undefined);
        if (held) {
            // Early, unless this proxy has evidence the server is not there — in which case the
            // honest word for the same bytes is "offline", and the shell shows it. A blob read is
            // never the one that *finds out*, since it no longer touches the network.
            answerFromStore(
                ctx,
                path,
                response,
                held,
                await downloadName(ctx, url, held.contentType),
                !ctx.reach.seemsOffline(),
                rangeOf(request)
            );
            return true;
        }
    }
    return false;
}

/**
 * A read this machine can answer in full, answered from the copy while connected (ADR 0135):
 * container reads from the model, the launch reads and a blob's source from what was stored. True
 * when answered.
 */
export async function answerFromCopy(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    path: string,
    store: LocalStore | undefined
): Promise<boolean> {
    /*
     * **The copy first, while connected, when the window asks for it** (ADR 0135).
     *
     * On a slow connection a folder that waits for the server is a folder that does not open, on a
     * machine holding every row in it. The shell asks for these reads this way, draws what comes
     * back, and asks again without the header; that second answer is the server's and replaces
     * this one. Anything the copy cannot say in full falls through to the ordinary forward.
     *
     * Both halves of the copy are offered, in the order they are offline: rows first, and then the
     * two body reads, which are composed from this peer's own content documents rather than held
     * as rows (`answerBatched`). A transcript needs the second as much as the first — a page of
     * messages this machine holds, whose text it also holds, and both of them behind the network.
     */
    /*
     * **The copy answers, connected or not, whatever it can answer in full** (ADR 0135).
     *
     * It is kept level by the push — rows as they change, documents as they settle, a catch-up on
     * every connection — and a window is told of every change once the copy has it (the
     * gateway). So a read it can answer whole is answered here and that is the answer: no second
     * read behind it, and no wait on the network for something this machine holds. What it
     * cannot answer whole — a level never listed, an id it does not hold, a document it has
     * never had — goes to the server, and what comes back is written down for next time.
     *
     * A shell from before ADR 0135 still sends {@link copyFirstHeader}, and is answered below the
     * way it expects: marked, so it asks again, and partial where the offline answer is partial.
     */
    if (
        request.headers[copyFirstHeader] === "1" ||
        (request.method ?? "GET") !== "GET" ||
        !carriesThisSession(ctx, request)
    ) {
        return false;
    }
    const route = match("GET", url.pathname) as RouteName | undefined;
    if (
        copyFirstRoutes.has(route as RouteName) &&
        ((await answerFromModel(ctx, request, url, response, false, true)) ||
            answerBatched(ctx, request, url, response, false, true))
    ) {
        ctx.reach.keepTheCopyLevel();
        return true;
    }
    /*
     * **The launch reads, the same way** (ADR 0135). The registry, the container types, the
     * saved workspaces and the shares, out of what was stored under their URLs. The gateway
     * keeps those level: it checks each on every connection, and refreshes one before it
     * passes on the frame that says it moved (`refreshLaunchRead`). One that was never stored
     * goes to the server below and is stored on the way back.
     */
    if (launchReadPaths.has(path)) {
        const held = store?.get(path);
        if (held && held.status === 200) {
            ctx.options.log.debug({ route }, "answered a launch read from the copy");
            answerFromStore(ctx, path, response, held, {}, "whole");
            ctx.reach.keepTheCopyLevel();
            return true;
        }
    }
    /*
     * **What a file is a picture of, the same way** (ADR 0135).
     *
     * The walk fetches this beside every blob's bytes and every answer that passes through is
     * kept (`store/offline.ts`), so the copy holds the server's own sentence for nearly every
     * attachment — and while connected it was asked again anyway. A chat transcript holds its
     * rows back until each message's files are known, so on a phone that was a round trip in
     * front of every room with a picture in it, on every open.
     *
     * A source is trusted while this copy still holds it. The copy is what this account may
     * read, and a container deleted or taken out of reach is forgotten here, so a kept answer
     * naming one that is gone is asked again rather than drawn as an embed nobody can open.
     * `null` is kept as said: it moves only when the account gains a share, and the walk lets
     * go of those answers then (`Backfill.settleShares`).
     */
    if (route === "blobSource") {
        const held = store?.get(path);
        if (held && held.status === 200 && (await sourceStillHeld(ctx, held.body))) {
            ctx.options.log.debug({ route }, "answered a blob's source from the copy");
            answerFromStore(ctx, path, response, held, {}, "whole");
            ctx.reach.keepTheCopyLevel();
            return true;
        }
    }
    return false;
}

/**
 * The answers a shell from before ADR 0135 asks for with {@link copyFirstHeader}: the remembered
 * session, the container reads and the stored launch reads, marked so that it asks again. True
 * when answered.
 */
export async function answerCopyFirst(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    path: string,
    store: LocalStore | undefined
): Promise<boolean> {
    /*
     * **The session this machine remembers, ahead of the server** (ADR 0002).
     *
     * Everything above is a read the window makes *after* it is let in, and it is not let in
     * until this answers: the router awaits the refresh before it renders a route, so a slow
     * one is a blank window with a copy of everything sitting behind it. Answered from here
     * the app is up at once and **behaves exactly as it does offline** — which is what it is,
     * until the shell's own second call comes back with a session the server issued.
     */
    if (
        request.method === "POST" &&
        url.pathname === "/api/auth/refresh" &&
        // Only where there is a copy to be offline *with*. An installation without one — no
        // keyring, so no store and no rows — would let the window in and then have nothing to
        // answer it with, which is a blank window with a spinner instead of a blank window.
        // `ctx.options.store`, not the `store` above: that one is deliberately refused for
        // `/api/auth/*`, because a session is the one thing a cache must not answer for.
        ctx.options.store !== undefined &&
        answerRefreshOffline(ctx, response, true)
    ) {
        return true;
    }
    const route = match("GET", url.pathname) as RouteName | undefined;
    if (
        copyFirstRoutes.has(route as RouteName) &&
        // Containers are the copy's, and the copy answers them only to its own session — the rule
        // `answerFromModel` keeps (security review 2026-12-14, M11). The stored launch reads below
        // are asked before the shell holds any token, which is what this header was for.
        carriesThisSession(ctx, request) &&
        ((await answerFromModel(ctx, request, url, response, true)) || answerBatched(ctx, request, url, response, true))
    ) {
        return true;
    }
    /*
     * **The launch reads, out of the response cache** (ADR 0002).
     *
     * These are the handful whose URL *is* the question — the plugin registry, the saved
     * workspaces, the container types, the shares, the notifications — so what the last
     * online launch stored under that URL is the answer to the same question, and the store
     * has held every one of them for the offline case all along. They were nonetheless
     * fetched over the network on every launch, and between them they are the difference
     * between a window that is drawn and a window that is a skeleton with no panes in it.
     *
     * Only a shell from before ADR 0135 asks this way now; a newer one asks once, without the
     * header, and is answered whole above.
     */
    if (storedCopyFirstRoutes.has(route as RouteName)) {
        const held = store?.get(path);
        if (held && held.status < 400) {
            ctx.options.log.debug({ route }, "answered a launch read from the store, ahead of the server");
            answerFromStore(ctx, path, response, held, {}, true);
            return true;
        }
    }
    return false;
}
