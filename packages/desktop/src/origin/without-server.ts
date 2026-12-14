import type { IncomingMessage, ServerResponse } from "node:http";
import type { URL } from "node:url";
import { match } from "@note/protocol";
import { servedFromCopy, whyUnavailable } from "../store/offline.js";
import type { LocalStore } from "../store/store.js";
import { answerFromStore, answerJson, offlineError } from "./answers.js";
import type { OriginContext } from "./context.js";
import { downloadName, savedAs, withoutDownload } from "./download-names.js";
import { offlineHeader } from "./headers.js";
import { answerRefreshOffline } from "./held-session.js";
import { answerBatched, answerFromModel } from "./model-reads.js";
import { rangeOf } from "./wire.js";

/**
 * A read the server did not hear (ADR 0041, 0107): answered out of the local index, the session this
 * machine remembers, the rows, the stored answers — or with the 503 that says which of the three
 * reasons it is that none of them could.
 *
 * A module of its own because a refused connection, a hang and an impostor's reply all end here, and
 * the order the copy is consulted in is the policy for being offline.
 */

/**
 * Everything this machine can do when the server is not reachable, whether it said so or not.
 *
 * Extracted so that a connection which is refused and a connection which is *answered by
 * something else* take the same path. They are the same situation — the platform did not hear the
 * request — and the only difference is how loudly the network lied about it.
 */
export async function answerWithoutServer(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    path: string,
    store: LocalStore | undefined,
    error?: unknown
): Promise<void> {
    // Search is the one thing the copy cannot answer from a stored response — a query it has
    // never seen has no cached answer — so it has an index of its own (ADR 0041).
    if (ctx.options.search && url.pathname === "/api/search") {
        await answerSearch(ctx, url, response);
        return;
    }

    // The session, which this process is holding and the server is not there to renew. This is
    // the line that keeps somebody signed in through a tunnel that answers 401 to everything.
    if (request.method === "POST" && url.pathname === "/api/auth/refresh") {
        answerRefreshOffline(ctx, response);
        return;
    }

    // Containers, out of rows rather than out of the URL they arrived on (ADR 0135). First,
    // because a level held as rows answers any paging of itself and a stored page answers only
    // the paging it was fetched in; and falling through, because the cache may still hold a URL
    // the model has no rows for.
    if (await answerFromModel(ctx, request, url, response)) {
        return;
    }

    /*
     * The network, not the server. Everything the local copy has is fair game; everything it
     * does not have is an honest failure the shell can show, rather than a hang.
     *
     * Wrapped, because **the last thing that may throw here is the fallback**. A store that has
     * been closed — the teardown on the way out, with a window still asking — threw "database is
     * not open" out of this method, past the 503 below, into the server's catch-all: a `502` with
     * no offline header, which reads to the shell as the *server* having answered. Seen in the
     * field on `/api/health`, which is the one request whose answer the whole verdict is built
     * from.
     */
    let held: ReturnType<LocalStore["get"]> | undefined;
    try {
        held = store?.get(path);
    } catch (storeError) {
        ctx.options.log.warn({ err: storeError, path }, "the local copy could not be read");
    }
    if (held) {
        ctx.options.log.debug({ path }, "answered from the local copy");
        const named = await downloadName(ctx, url, held.contentType);
        answerFromStore(ctx, path, response, held, named, false, rangeOf(request));
        return;
    }

    /*
     * **The same bytes, asked for with `&download=1`.**
     *
     * The copy is keyed by the URL the shell asked with, and Save asks with one more parameter
     * than the viewer does (`lib/blobs.ts`, `blobContentUrl`). Nothing writes that key — the
     * push and the walk both store the plain one — so Save on a fully copied file was a 503
     * beside a preview that had just drawn the very same object.
     *
     * The parameter does not change the bytes. It changes what the *server* puts in
     * `content-disposition`, which is a header this can write for itself.
     */
    if (store && (await answerDownloadFromPlain(ctx, request, url, response, path, store))) {
        return;
    }

    // The batched reads, composed from rows this machine holds under other keys. See
    // `OfflineContainers.batch` (store/containers.ts) for why a stored response can never answer them.
    if (answerBatched(ctx, request, url, response)) {
        return;
    }

    /*
     * **Which of the three this is** (ADR 0107).
     *
     * One 503 used to mean all of: this route has no offline implementation and should have one;
     * this route has one and this URL was never copied; and this route can never be answered here.
     * Nothing could tell them apart — not the shell, not a person reading a report — which is how
     * "Everything" shipped twice with no documents in it and looked, from every angle available,
     * like a copy that had finished. `store/offline.ts` is the table that decides, and it is
     * exhaustive over the catalogue, so a route added to the platform is classified or this
     * package does not compile.
     */
    const route = match(request.method ?? "GET", url.pathname);
    const copyable = servedFromCopy(route);
    ctx.options.log.debug(
        { err: error, path, route, copyable },
        copyable ? "no server, and the copy does not hold this" : "no server, and this needs one"
    );
    // `copyable` so the shell can tell a gap in the copy from something that was never going to
    // work here: "it has not been copied yet" and "this needs the server" are different
    // sentences to put in front of somebody, and only one of them is worth waiting on.
    answerJson(ctx, response, 503, offlineError(whyUnavailable(route), { copyable }));
}

/**
 * Answers a `&download=1` read from the bytes the copy holds under the plain URL, named for
 * saving. False when the URL is not such a read or the copy holds no such bytes.
 */
async function answerDownloadFromPlain(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    path: string,
    store: LocalStore
): Promise<boolean> {
    const plain = withoutDownload(url);
    if (!plain) {
        return false;
    }
    let bytes: ReturnType<LocalStore["get"]> | undefined;
    try {
        bytes = store.get(plain);
    } catch (storeError) {
        ctx.options.log.warn({ err: storeError, path: plain }, "the local copy could not be read");
    }
    if (bytes) {
        ctx.options.log.debug({ path }, "answered a download from the copy's own bytes");
        answerFromStore(
            ctx,
            plain,
            response,
            bytes,
            await savedAs(ctx, url, bytes.contentType),
            false,
            rangeOf(request)
        );
        return true;
    }
    return false;
}

/**
 * A search over what is here, in the platform's own answer shape so the shell needs no branch.
 *
 * **Every filter the platform's query has**, since ADR 0041: `container` walks a subtree, and the
 * date range and the type list are `where` clauses. Under ADR 0041 the last three were dropped
 * silently and `container` was declined outright, which is what the container search panel had to
 * refuse offline — a filter quietly ignored makes results look like a smaller answer rather than
 * a different question.
 */
async function answerSearch(ctx: OriginContext, url: URL, response: ServerResponse): Promise<void> {
    const container = url.searchParams.get("container");
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    const createdFrom = url.searchParams.get("createdFrom");
    const createdTo = url.searchParams.get("createdTo");
    try {
        const answer = await ctx.options.search!.search({
            q: url.searchParams.get("q") ?? "",
            type: url.searchParams.getAll("type"),
            ...(container ? { container } : {}),
            ...(from ? { from } : {}),
            ...(to ? { to } : {}),
            ...(createdFrom ? { createdFrom } : {}),
            ...(createdTo ? { createdTo } : {}),
            limit: Number(url.searchParams.get("limit") ?? 20),
            offset: Number(url.searchParams.get("offset") ?? 0)
        });
        response.writeHead(200, { "content-type": "application/json", [offlineHeader]: "1" });
        response.end(JSON.stringify(answer));
    } catch (error) {
        // The index is a cache of a cache; one that cannot answer is not a reason to hang the
        // request that asked. The shell shows the offline failure it already knows how to show.
        ctx.options.log.warn({ err: error }, "the local index could not answer a search");
        answerJson(
            ctx,
            response,
            503,
            offlineError("There is no server, and this machine's own index could not answer the search.", {
                copyable: false
            })
        );
    }
}
