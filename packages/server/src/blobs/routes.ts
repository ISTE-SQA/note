import {
    apiErrorSchema,
    blobAccessQuerySchema,
    blobContentQuerySchema,
    blobSchema,
    blobSourceSchema,
    createUploadRequestSchema,
    idSchema,
    updateBlobRequestSchema,
    uploadTicketSchema
} from "@note/protocol";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { registerRawBodyScope } from "../http/raw-body.js";
import { behindAppProxy } from "../http/transport.js";
import { actorOf } from "../auth/principal.js";
import type { BlobContent, BlobContentHead } from "./service.js";

/**
 * Upload, download and safety-flag routes (ADR 0005). An upload is two steps — ask, then
 * `PUT` the bytes here — and a download is this process reading the object and writing it to the
 * response. **Nothing outside the server ever addresses object storage**, which is what keeps
 * `connect-src 'self'` intact and leaves exactly one place where a permission is checked.
 *
 * Both directions stream: a 200 MB attachment occupies a socket and a few buffers, never a copy of
 * itself in memory.
 *
 * Every route names the container the caller is reading the blob through. A blob is not an
 * access-control subject: deduplication means one object can belong to several people's containers,
 * so the container is what carries the ACL and the `blob_reference` row is what has to join the two.
 */

const paramsSchema = z.object({ id: idSchema });

/** Registers the upload, download and metadata routes, in that order; the file comment says why. */
export async function registerBlobRoutes(app: FastifyInstance): Promise<void> {
    await registerUploadRoutes(app);
    registerDownloadRoute(app);
    registerBlobMetadataRoutes(app);
    registerBlobSafetyRoute(app);
}

/** Asking to upload, and the streaming `PUT` of the bytes in its own parser scope. */
async function registerUploadRoutes(app: FastifyInstance): Promise<void> {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const blobs = app.blobService;

    routes.post(
        "/api/blobs",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["blobs"],
                body: createUploadRequestSchema,
                response: {
                    201: uploadTicketSchema,
                    400: apiErrorSchema,
                    403: apiErrorSchema,
                    404: apiErrorSchema,
                    413: apiErrorSchema
                }
            }
        },
        async (request, reply) => {
            const ticket = await blobs.requestUpload(actorOf(request), request.body);
            return reply.status(201).send(ticket);
        }
    );

    /**
     * The bytes, on their way in. Hashed as they pass and written through to the store, so there is
     * no moment at which an unverified object exists and no second pass to read it back.
     *
     * Registered in its own encapsulated scope for the sake of one line: a content-type parser that
     * hands the request over untouched. Fastify's own parsers assemble a body before the handler
     * runs, which for a file is the whole thing in memory — the outcome a streaming path exists to
     * prevent — and a catch-all is needed because a browser sends the file's own type, not a fixed
     * one. Encapsulated so that decision reaches this route and no other.
     *
     * Note that `bodyLimit` does **not** apply to a parser that declines to read: the limit is
     * enforced by `BlobService` as it counts the bytes past, which is the only place that knows how
     * many were promised.
     */
    await registerRawBodyScope(app, (scope) => {
        scope.withTypeProvider<ZodTypeProvider>().put(
            "/api/blobs/:id/content",
            {
                preHandler: app.requireUserOrService,
                schema: {
                    tags: ["blobs"],
                    params: paramsSchema,
                    querystring: blobAccessQuerySchema,
                    response: { 200: blobSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema }
                }
            },
            async (request) =>
                blobs.receiveUpload(actorOf(request), request.params.id, request.query.containerId, request.raw)
        );
    });
}

/**
 * `GET /api/blobs/:id/content`: the bytes streamed out, with ranges, ETags and a sandboxing CSP — and
 * `HEAD` beside it, answered from the row.
 */
function registerDownloadRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const blobs = app.blobService;

    /**
     * The bytes, on their way out: read from the store and written to the response.
     *
     * A `Range` header is passed through, so a media element can seek and an interrupted download can
     * resume without this route learning how either works. `private` caching, because the answer
     * depends on who asked — the same URL is a 404 for the next person.
     *
     * **`HEAD` is registered here rather than left to Fastify** (security review 2026-12-14, L20).
     * Fastify's own HEAD route runs the GET handler and `resume()`s whatever stream it sent, so a HEAD
     * read the whole object out of the store to throw it away. Naming `HEAD` in the methods turns that
     * route off; the handler answers it from the row (`BlobService.headContent`) and opens nothing.
     */
    routes.route({
        method: ["GET", "HEAD"],
        url: "/api/blobs/:id/content",
        preHandler: app.requireUserOrService,
        schema: {
            tags: ["blobs"],
            params: paramsSchema,
            querystring: blobContentQuerySchema
            // No `response` schema, deliberately. What this route sends is a stream, which Fastify
            // pipes rather than serialises, and declaring a shape for it would only teach the type
            // provider to reject the two statuses that are the point of the route (200 and 206).
            // Errors still go through the one error handler, in the one shape, as everywhere else.
        },
        handler: async (request, reply) => {
            const asked = {
                download: request.query.download,
                // Not for an installed app's window: see `behindAppProxy`.
                ...(request.headers["if-none-match"] &&
                    !behindAppProxy(request.headers) && { ifNoneMatch: request.headers["if-none-match"] })
            };
            const { id } = request.params;
            const { containerId } = request.query;
            const content =
                request.method === "HEAD"
                    ? await blobs.headContent(actorOf(request), id, containerId, asked)
                    : await blobs.openContent(actorOf(request), id, containerId, {
                          ...asked,
                          ...(request.headers.range && { range: request.headers.range })
                      });
            return sendContent(reply, behindAppProxy(request.headers), content);
        }
    });
}

/** Writes what `openContent` or `headContent` answered: the headers, and the body when there is one. */
function sendContent(reply: FastifyReply, appProxy: boolean, content: BlobContent | BlobContentHead): FastifyReply {
    if (content.status === 304) {
        return reply
            .status(304)
            .header("etag", content.etag)
            .header("cache-control", "private, max-age=0, must-revalidate")
            .send();
    }
    reply
        .status(content.status)
        .header("content-type", content.contentType)
        .header("content-disposition", content.disposition)
        .header("accept-ranges", "bytes")
        // Bytes somebody uploaded, served from the platform's own origin. `sandbox` puts them in an
        // opaque origin with no scripts, so the one type that has to stay renderable and can carry
        // code — an SVG opened directly rather than through an `<img>` — cannot run any.
        // `default-src 'none'` stops anything that does render from fetching more. The API sets no
        // CSP of its own (helmet is registered with it off), so this is the only policy these
        // responses will ever carry.
        .header("content-security-policy", "sandbox; default-src 'none'")
        .header("x-content-type-options", "nosniff")
        .header("cache-control", "private, max-age=0, must-revalidate")
        .header("etag", content.etag);
    if (appProxy) {
        reply.removeHeader("etag");
    }
    if (content.contentLength !== undefined) {
        reply.header("content-length", String(content.contentLength));
    }
    if ("contentRange" in content && content.contentRange) {
        reply.header("content-range", content.contentRange);
    }
    // A HEAD sends nothing, and Fastify leaves the content-length above as it is for one.
    return reply.send("body" in content ? content.body : undefined);
}

/** A blob's source container, its metadata, and setting its safety flag. */
function registerBlobMetadataRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const blobs = app.blobService;

    /**
     * "What is this a picture of?" — the container these bytes were exported from, when the caller may
     * see it. What lets a mirrored copy of something sent from here be drawn as the thing itself;
     * see `BlobService.exportedFrom`.
     */
    routes.get(
        "/api/blobs/:id/source",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["blobs"],
                params: paramsSchema,
                querystring: blobAccessQuerySchema,
                response: { 200: blobSourceSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => ({
            containerId:
                (await blobs.exportedFrom(actorOf(request), request.params.id, request.query.containerId))
                    ?.containerId ?? null
        })
    );

    routes.get(
        "/api/blobs/:id",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["blobs"],
                params: paramsSchema,
                querystring: blobAccessQuerySchema,
                response: { 200: blobSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => blobs.get(actorOf(request), request.params.id, request.query.containerId)
    );
}

/**
 * Setting a blob's safety flag — and telling the person's other windows and devices, and everybody
 * who may read a container holding the file, whose windows say `blob.safetyChanged` to their plugins
 * as the window that asked does (2026-12-14).
 */
function registerBlobSafetyRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const blobs = app.blobService;

    routes.patch(
        "/api/blobs/:id",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["blobs"],
                params: paramsSchema,
                querystring: blobAccessQuerySchema,
                body: updateBlobRequestSchema,
                response: { 200: blobSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => {
            const blob = await blobs.setSafety(
                actorOf(request),
                request.params.id,
                request.query.containerId,
                request.body.safety
            );
            // The person's other windows say `blob.safetyChanged` too, as the one that asked does, and
            // so do the windows of everybody the guard lets read a container holding the file.
            app.notify.blobSafetyChanged(request.service ? undefined : request.principal?.userId, blob.id, blob.safety);
            return blob;
        }
    );
}
