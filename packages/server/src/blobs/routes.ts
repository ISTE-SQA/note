import {
    apiErrorSchema,
    blobAccessQuerySchema,
    blobContentQuerySchema,
    blobSchema,
    blobSourceSchema,
    containerIdsQuerySchema,
    readContainerBlobListsResponseSchema,
    CONTENTS_LIMIT,
    createUploadRequestSchema,
    idSchema,
    updateBlobRequestSchema,
    uploadTicketSchema
} from "@note/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { behindAppProxy } from "../http/transport.js";
import type { Blob } from "@note/protocol";
import type { Actor } from "../auth/principal.js";

/**
 * Upload, download and safety-flag routes (ADR 0005, ADR 0007). An upload is two steps — ask, then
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

/** As in `containers/routes.ts`: `requireUserOrService` sets exactly one of the two, so this is total. */
function actorOf(request: FastifyRequest): Actor {
    return request.service ? { service: request.service } : request.principal!.userId;
}

export async function registerBlobRoutes(app: FastifyInstance): Promise<void> {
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
    await app.register(async (scope) => {
        // Every parser, not just a catch-all: Fastify ships parsers for JSON and text, and those
        // *consume* the request before the handler runs. A `text/plain` upload would otherwise arrive
        // here already drained — which it did, and the store rejected a zero-byte body while the
        // client believed it had sent a file.
        scope.removeAllContentTypeParsers();
        scope.addContentTypeParser("*", (_request, payload, done) => {
            done(null, payload);
        });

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

    /**
     * The bytes, on their way out: read from the store and written to the response.
     *
     * A `Range` header is passed through, so a media element can seek and an interrupted download can
     * resume without this route learning how either works. `private` caching, because the answer
     * depends on who asked — the same URL is a 404 for the next person.
     */
    routes.get(
        "/api/blobs/:id/content",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["blobs"],
                params: paramsSchema,
                querystring: blobContentQuerySchema
                // No `response` schema, deliberately. What this route sends is a stream, which Fastify
                // pipes rather than serialises, and declaring a shape for it would only teach the type
                // provider to reject the two statuses that are the point of the route (200 and 206).
                // Errors still go through the one error handler, in the one shape, as everywhere else.
            }
        },
        async (request, reply) => {
            const content = await blobs.openContent(actorOf(request), request.params.id, request.query.containerId, {
                download: request.query.download,
                ...(request.headers.range && { range: request.headers.range }),
                // Not for an installed app's window: see `behindAppProxy`.
                ...(request.headers["if-none-match"] &&
                    !behindAppProxy(request.headers) && { ifNoneMatch: request.headers["if-none-match"] })
            });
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
                // Bytes somebody uploaded, served from the platform's own origin. `sandbox` puts them
                // in an opaque origin with no scripts, so the one type that has to stay renderable and
                // can carry code — an SVG opened directly rather than through an `<img>` — cannot run
                // any. `default-src 'none'` stops anything that does render from fetching more.
                // The API sets no CSP of its own (helmet is registered with it off), so this is the
                // only policy these responses will ever carry.
                .header("content-security-policy", "sandbox; default-src 'none'")
                .header("x-content-type-options", "nosniff")
                .header("cache-control", "private, max-age=0, must-revalidate")
                .header("etag", content.etag);
            if (behindAppProxy(request.headers)) {
                reply.removeHeader("etag");
            }
            if (content.contentLength !== undefined) {
                reply.header("content-length", String(content.contentLength));
            }
            if (content.contentRange) {
                reply.header("content-range", content.contentRange);
            }
            return reply.send(content.body);
        }
    );

    /**
     * "What is this a picture of?" — the container these bytes were exported from, when the caller may
     * see it. What lets a mirrored copy of something sent from here be drawn as the thing itself
     * (§7.7); see `BlobService.exportedFrom`.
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
        async (request) =>
            blobs.setSafety(actorOf(request), request.params.id, request.query.containerId, request.body.safety)
    );

    /**
     * Which blobs each of many containers references (ADR 0133).
     *
     * Almost always the empty list, which is exactly why one container at a time was waste: the
     * desktop walk spent a request per container to be told "none" for all but a few hundred of them.
     * Static path before `:id`, and a container the caller may not read is left out rather than
     * reported — the rule every batched read follows.
     */
    routes.get(
        "/api/containers/blobs",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["blobs"],
                querystring: containerIdsQuerySchema,
                response: { 200: readContainerBlobListsResponseSchema, 400: apiErrorSchema }
            }
        },
        async (request) => {
            const actor = actorOf(request);
            const ids = [...new Set(request.query.ids.split(",").filter(Boolean))].slice(0, CONTENTS_LIMIT);
            /*
             * **One walk and one query for the hundred** (ADR 0146).
             *
             * This was sixteen concurrent `listForContainer` calls at a time, each of which is a
             * permission walk to the root and a join — a hundred of both for a question that is one
             * of each. `listEachContainer` is the form written for the socket push, which had this
             * reasoning first; the comment beside it said a route "making requests over a network"
             * was right to pay the per-item cost, and measuring a copy said otherwise. It was the
             * most expensive route left: 338ms for a hundred containers, against 101ms for their text
             * projections.
             *
             * A **service** actor keeps the loop: its reach is by container type (D9) rather than by
             * an ACL, so there is no set to filter and no walk to share.
             */
            if (typeof actor === "string") {
                const listings = await blobs.listEachContainer(actor, ids);
                return {
                    items: ids.flatMap((id) => {
                        const found = listings.get(id);
                        return found ? [{ id, blobs: found }] : [];
                    })
                };
            }
            const items: { id: string; blobs: Blob[] }[] = [];
            // Sixteen at a time, as the batched container reads do: a hundred listings starting
            // together would hold the database pool for the length of the read.
            for (let index = 0; index < ids.length; index += 16) {
                const found = await Promise.all(
                    ids.slice(index, index + 16).map(async (id) => {
                        const blobsOf = await blobs.listForContainer(actor, id).catch(() => undefined);
                        return blobsOf ? { id, blobs: blobsOf } : undefined;
                    })
                );
                items.push(...found.filter((entry) => entry !== undefined));
            }
            return { items };
        }
    );

    routes.get(
        "/api/containers/:id/blobs",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["blobs"],
                params: paramsSchema,
                response: { 200: z.array(blobSchema), 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => blobs.listForContainer(actorOf(request), request.params.id)
    );
}
