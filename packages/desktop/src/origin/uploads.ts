import type { IncomingMessage, ServerResponse } from "node:http";
import type { URL } from "node:url";
import { createUploadRequestSchema, idSchema, match, type UploadTicket } from "@note/protocol";
import type { LocalStore } from "../store/store.js";
import { contentPath, rowPath, UploadRefused, type LocalUploads } from "../store/uploads.js";
import { answerFromStore, answerJson, platformError } from "./answers.js";
import type { OriginContext } from "./context.js";
import { savedAs } from "./download-names.js";
import { forwardJson } from "./json-forward.js";
import { collect, decodedAway, hopByHop } from "./wire.js";

/**
 * A file taken by this machine and delivered from here (ADR 0227): the two calls of an upload
 * answered locally, the reads of a file still on its way, and the calls that must wait until its
 * bytes are on the server.
 *
 * A module of its own because it is one sub-protocol of the proxy with `LocalUploads` behind it —
 * every step of it asks the same question, whether a file is still waiting, and nothing else in the
 * origin does.
 */

/**
 * **A file, taken by this machine** (ADR 0227): the two calls of an upload (ADR 0005).
 *
 * `POST /api/blobs` asks the server for a ticket when there is one, because the server decides
 * quota and access and its id is good on every version of it; with no server the ticket is made
 * here and queued (`LocalUploads.ticketHere`). `PUT /api/blobs/:id/content` is never forwarded:
 * the bytes go into the copy under the URL they are read from, the `PUT` goes into the outbox, and
 * the window has its answer before a byte has left — which is what makes a pasted picture appear
 * at once rather than after the network has carried it there and back.
 *
 * Nothing changes for an installation that keeps no copy: with no `uploads` both calls go to the
 * server as they always did.
 */
export async function takeUpload(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    tryServer: boolean
): Promise<boolean> {
    const uploads = ctx.options.uploads;
    const method = request.method ?? "GET";
    const route = match(method, url.pathname);
    if (
        !uploads ||
        (route !== "blobCreate" && route !== "blobContentSet") ||
        ctx.options.session.policy().mode === "nothing"
    ) {
        return false;
    }
    const body = await collect(request);

    if (route === "blobContentSet") {
        await takeUploadContent(ctx, request, url, response, uploads, body);
        return true;
    }

    let parsed: ReturnType<typeof createUploadRequestSchema.safeParse>;
    try {
        parsed = createUploadRequestSchema.safeParse(JSON.parse(body.toString("utf8")));
    } catch {
        parsed = createUploadRequestSchema.safeParse(undefined);
    }
    const server = tryServer ? ctx.options.session.serverUrl() : undefined;
    if (server && (await ticketFromServer(ctx, request, url, response, uploads, { body, parsed, server }))) {
        return true;
    }
    if (!parsed.success) {
        // Nothing to queue: the platform would refuse it, so this says so now rather than later.
        answerJson(ctx, response, 400, platformError("bad_request", "That is not an upload request."));
        return true;
    }
    answerJson(ctx, response, 201, uploads.ticketHere(parsed.data));
    return true;
}

/** A file's bytes, taken into the copy and the outbox (ADR 0227), or refused as the platform would. */
async function takeUploadContent(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    uploads: LocalUploads,
    body: Buffer
): Promise<void> {
    const blobId = /^\/api\/blobs\/([^/]+)\/content$/.exec(url.pathname)?.[1];
    const containerId = url.searchParams.get("containerId");
    if (!blobId || !containerId || !idSchema.safeParse(blobId).success || !idSchema.safeParse(containerId).success) {
        answerJson(ctx, response, 400, platformError("bad_request", "A file needs a blob and a container."));
        return;
    }
    const contentType = String(request.headers["content-type"] ?? "application/octet-stream");
    try {
        const blob = await uploads.take(blobId, containerId, body, contentType);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(blob));
    } catch (error) {
        if (!(error instanceof UploadRefused)) {
            throw error;
        }
        answerJson(ctx, response, 400, platformError("bad_request", error.message));
    }
}

/**
 * An upload request put to the server, whose ticket is remembered beside the window's answer.
 * False when there is no server to put it to, so that the ticket is made here instead.
 */
async function ticketFromServer(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    uploads: LocalUploads,
    ask: { body: Buffer; parsed: ReturnType<typeof createUploadRequestSchema.safeParse>; server: string }
): Promise<boolean> {
    const { body, parsed, server } = ask;
    try {
        const forwarded = await forwardJson(ctx, request, url, body, server);
        const answer = Buffer.from(await forwarded.arrayBuffer());
        if (forwarded.ok && parsed.success) {
            try {
                uploads.ticketed(parsed.data, JSON.parse(answer.toString("utf8")) as UploadTicket);
            } catch {
                // Not a ticket after all; the window gets whatever it was, as it always did.
            }
        }
        const out: Record<string, string> = {};
        forwarded.headers.forEach((value, name) => {
            if (!hopByHop.has(name) && !decodedAway.has(name) && name !== "set-cookie" && name !== "content-length") {
                out[name] = value;
            }
        });
        response.writeHead(forwarded.status, out);
        response.end(answer);
        return true;
    } catch {
        // No server. The ticket is made here, below.
    }
    return false;
}

/**
 * **A file still on its way, read back from this machine** (ADR 0227).
 *
 * Its bytes are in the copy under the content URL, which the blob shortcut below already answers —
 * but only that exact URL, and the server has nothing at all yet: it answers 404 for a blob whose
 * bytes have not arrived. So the three reads of a waiting file are answered here, ahead of both:
 * its row (what the viewer reads its safety flag off), what it is an export of (nothing — it was
 * just made), and its bytes in any form the shell asks, a download included.
 */
export async function answerWaitingUpload(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    store: LocalStore
): Promise<boolean> {
    const uploads = ctx.options.uploads;
    if (!uploads || !url.pathname.startsWith("/api/blobs/")) {
        return false;
    }
    const route = match("GET", url.pathname);
    const blobId = /^\/api\/blobs\/([^/]+)/.exec(url.pathname)?.[1];
    const containerId = url.searchParams.get("containerId");
    if (!blobId || !containerId || !uploads.isWaiting(blobId)) {
        return false;
    }
    if (route === "blobSource") {
        answerJson(ctx, response, 200, { containerId: null }, false);
        return true;
    }
    const held =
        route === "blob"
            ? store.get(rowPath(blobId, containerId))
            : route === "blobContent"
              ? await store.getAsync(contentPath(blobId, containerId))
              : undefined;
    if (!held) {
        return false;
    }
    const download =
        route === "blobContent" && url.searchParams.has("download") ? await savedAs(ctx, url, held.contentType) : {};
    answerFromStore(ctx, url.pathname + url.search, response, held, download, "whole", request.headers.range);
    return true;
}

/**
 * Holds a call that acts on a file until that file is on the server (ADR 0227).
 *
 * A render of the container a picture was just stored in, or a change to a waiting file's safety
 * flag, is work the server does on bytes it does not have yet. Tried once with a delivery in
 * front of it; if the file cannot go, the call goes anyway and the server says what it says,
 * which is no worse than before this existed.
 */
export async function afterUploadsItNames(
    ctx: OriginContext,
    request: IncomingMessage,
    url: URL,
    text: string
): Promise<void> {
    const uploads = ctx.options.uploads;
    const route = match(request.method ?? "GET", url.pathname);
    if (!uploads || (route !== "containerExportCreate" && route !== "blobUpdate")) {
        return;
    }
    const named = uploads.namedIn(text);
    if (named.length > 0 && !ctx.reach.seemsOffline()) {
        await uploads.deliver(named);
    }
}
