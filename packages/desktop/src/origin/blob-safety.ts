import type { IncomingMessage, ServerResponse } from "node:http";
import type { URL } from "node:url";
import { idSchema, match, updateBlobRequestSchema } from "@note/protocol";
import type { OriginOptions } from "../origin.js";
import type { LocalStore } from "../store/store.js";
import { rowPath } from "../store/uploads.js";
import { answerJson, offlineError, platformError } from "./answers.js";
import type { OriginContext } from "./context.js";
import { forwardJson } from "./json-forward.js";
import { copyToChange } from "./queued-writes.js";
import { firstByteMs, fromThePlatform } from "./reachability.js";
import { afterUploadsItNames } from "./uploads.js";
import { collect, jsonHeaders } from "./wire.js";

/**
 * A file marked safe, or unsafe again, with or without a server (§7.2, ADRs 0042 and 0103): the
 * flag put to the server when there is one and its answer kept in passing, or changed in the copy's
 * row and queued when there is not.
 *
 * A module of its own because the flag is a field of a row two halves of the copy answer for — the
 * model's listings and the row kept under the blob's own URL — and both have to hear of a change.
 */

/**
 * **"I have looked at this file"**, with or without a server (§7.2, ADRs 0042 and 0103).
 *
 * `PATCH /api/blobs/:id` and nothing else: the safe/unsafe flag, which the file view gates a PDF
 * behind until somebody vouches for it.
 *
 * ### Why it is not `server`
 *
 * It was, and the refusal was the one thing standing between a person and a file this machine
 * already held in full. A PDF copied for offline use opened behind the gate, "Mark safe" was
 * pressed, and the answer was a toast saying "This needs the server" — about a decision that is
 * the person's to make, on bytes that were sitting right here (reported 2026-10-10). The flag is
 * a field of a row this copy holds, so it is the same arrangement as a saved workspace's patch
 * above: the row changed here and answered, the call queued, and the courier delivering it
 * when there is a server. The client announces the change (`blob.safetyChanged`) from the 200
 * exactly as it does online, so every view of the file stops asking at once.
 *
 * ### With a server
 *
 * Forwarded, and the answer read in passing and never stored: replayed, a `PATCH` would be this
 * machine answering a write. But its answer is the blob's row as it now is, and the copy answers
 * `GET /api/blobs/:id` from rows — ahead of the cache — so without this a file marked safe went
 * on reading as unsafe offline until some listing happened to be re-sent. A file still on its way
 * (ADR 0227) is delivered first, because the server cannot flag bytes it has not got.
 *
 * The body is read before forwarding rather than streamed, which is why this is a path of its
 * own and not a branch of the ordinary proxy: a streamed body is gone by the time the proxy finds
 * out there is no server, and the copy would have nothing to apply.
 */
export async function safetyOffline(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    tryServer: boolean
): Promise<boolean> {
    if (match(request.method ?? "GET", url.pathname) !== "blobUpdate") {
        return false;
    }
    const body = await collect(request);
    const blobId = /^\/api\/blobs\/([^/]+)$/.exec(url.pathname)?.[1];
    const containerId = url.searchParams.get("containerId");

    // Asked by trying, as everywhere else on this path, and never with an invented token.
    const server = tryServer ? ctx.options.session.serverUrl() : undefined;
    if (server && (await safetyFromServer(ctx, request, url, response, { body, server, blobId, containerId }))) {
        return true;
    }

    /*
     * Every refusal below is written here rather than left to fall through, for the reason
     * `layoutOffline` gives: the route is `outbox`, and the sentence `whyUnavailable` has for it
     * says something was queued.
     */
    const kept = copyToChange(ctx, response);
    if (!kept) {
        return true;
    }
    const { store, outbox } = kept;
    const patch = parsedSafetyPatch(body);
    if (
        !blobId ||
        !containerId ||
        !idSchema.safeParse(blobId).success ||
        !idSchema.safeParse(containerId).success ||
        !patch.success
    ) {
        // What the platform would say, now rather than from the queue a day later.
        answerJson(ctx, response, 400, platformError("bad_request", "That is not a change to a file's flag."));
        return true;
    }

    const row = await heldBlobRow(ctx, store, blobId, containerId);
    if (!row) {
        // Nothing to change and no business inventing a row — nor queuing a patch of a file this
        // machine has never seen through this container, which is a 404 saved up for later.
        answerJson(
            ctx,
            response,
            503,
            offlineError("There is no server, and this machine has no copy of that file.", { copyable: true })
        );
        return true;
    }

    await changeSafetyHere(ctx, url, response, outbox, { blobId, containerId, row, patch: patch.data });
    return true;
}

/** A `PATCH /api/blobs/:id` body, parsed as the platform would parse it; one that is not JSON fails. */
function parsedSafetyPatch(body: Buffer): ReturnType<typeof updateBlobRequestSchema.safeParse> {
    try {
        return updateBlobRequestSchema.safeParse(JSON.parse(body.toString("utf8")));
    } catch {
        return updateBlobRequestSchema.safeParse(undefined);
    }
}

/**
 * The flag changed through a server that answered, its answer kept in the copy in passing. False
 * when there was no server after all, or something else answered for it.
 */
async function safetyFromServer(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    ask: { body: Buffer; server: string; blobId: string | undefined; containerId: string | null }
): Promise<boolean> {
    const { body, server, blobId, containerId } = ask;
    await afterUploadsItNames(ctx, request, url, url.pathname);
    try {
        const forwarded = await forwardJson(ctx, request, url, body, server, "PATCH");
        // Something in between answering for the server is the server not being there, as on
        // the ordinary path (`fromThePlatform`).
        if (await fromThePlatform(forwarded)) {
            const answer = Buffer.from(await forwarded.arrayBuffer());
            if (forwarded.ok && blobId && containerId) {
                keepSafety(ctx, url, blobId, containerId, answer);
            }
            response.writeHead(forwarded.status, jsonHeaders(forwarded));
            response.end(answer);
            return true;
        }
        await forwarded.body?.cancel();
        ctx.reach.failed(url, firstByteMs, new Error(`answered ${forwarded.status} by something else`));
    } catch {
        // Answered below, from what this machine has.
    }
    return false;
}

/** The flag changed in the copy's row, answered with that row, and the call queued for the server. */
async function changeSafetyHere(
    ctx: OriginContext,
    url: URL,
    response: ServerResponse,
    outbox: NonNullable<OriginOptions["outbox"]>,
    change: {
        blobId: string;
        containerId: string;
        row: Record<string, unknown>;
        patch: NonNullable<ReturnType<typeof updateBlobRequestSchema.safeParse>["data"]>;
    }
): Promise<void> {
    const { blobId, containerId, row } = change;
    const { safety } = change.patch;
    const updated = { ...row, safety };
    keepSafety(ctx, url, blobId, containerId, Buffer.from(JSON.stringify(updated)));
    let title: string | undefined;
    try {
        title = (await ctx.options.model?.get(containerId))?.title || undefined;
    } catch {
        // A label without the file's name is still a label.
    }
    outbox.queue.add({
        method: "PATCH",
        path: url.pathname + url.search,
        payload: change.patch,
        label: `Mark ${title ?? "a file"} ${safety}`,
        // The container the flag was changed through, which is also the one the platform's guard
        // asks about when the courier delivers it.
        containerId
    });
    ctx.options.log.debug({ path: url.pathname }, "changed a file's flag in the copy and queued it");
    answerJson(ctx, response, 200, updated);
}

/**
 * The blob's row as this machine holds it, through this container: the model's (every listing
 * names it), or the copy's own for a file still on its way (ADR 0227), which no listing has yet.
 */
async function heldBlobRow(
    ctx: OriginContext,
    store: LocalStore,
    blobId: string,
    containerId: string
): Promise<Record<string, unknown> | undefined> {
    try {
        // Settled first, so a flag changed a moment ago here is the one that is changed again.
        await ctx.options.projection?.flush();
        const fromModel = await ctx.options.model?.blob(blobId, containerId);
        if (fromModel && typeof fromModel === "object") {
            return fromModel as Record<string, unknown>;
        }
        const held = store.get(rowPath(blobId, containerId));
        if (held?.status === 200) {
            const parsed: unknown = JSON.parse(held.body.toString("utf8"));
            return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
        }
    } catch (error) {
        ctx.options.log.warn({ err: error, blobId }, "the local copy could not be read");
    }
    return undefined;
}

/**
 * A blob's row as it now is, into everything here that answers for it: the projection, which
 * puts it into every listing naming those bytes (the flag is about the bytes, not one of their
 * homes), and the row the copy holds under the blob's own URL, if it holds one.
 */
function keepSafety(ctx: OriginContext, url: URL, blobId: string, containerId: string, row: Buffer): void {
    ctx.options.projection?.absorb("application/json", row, url.pathname);
    const store = ctx.options.store;
    if (!store || ctx.options.session.policy().mode === "nothing") {
        return;
    }
    const path = rowPath(blobId, containerId);
    try {
        if (store.get(path, { touch: false })) {
            store.put(path, { status: 200, contentType: "application/json", body: row });
        }
    } catch (error) {
        ctx.options.log.warn({ err: error, path }, "could not keep a file's flag");
    }
}
