import {
    apiErrorSchema,
    blobAccessQuerySchema,
    blobContentQuerySchema,
    blobLinkSchema,
    blobSchema,
    completeUploadRequestSchema,
    createUploadRequestSchema,
    idSchema,
    updateBlobRequestSchema,
    uploadTicketSchema
} from "@note/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Actor } from "../auth/principal.js";

/**
 * Upload, download and safety-flag routes (ADR 0005). An upload is three steps — ticket, PUT straight
 * to the bucket, confirm — and a download is a 302 to a presigned GET, because a redirect target is
 * not re-checked against the Content Security Policy and the bytes therefore never travel through
 * Node in either direction.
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

    routes.post(
        "/api/blobs/:id/complete",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["blobs"],
                params: paramsSchema,
                body: completeUploadRequestSchema,
                response: { 200: blobSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => blobs.completeUpload(actorOf(request), request.params.id, request.body.containerId)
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

    /**
     * The bytes, as a redirect. Never a proxied body: a 200 MB attachment would otherwise be read
     * into this process and written out again for every viewer, and the CSP would still forbid the
     * browser from fetching the bucket directly (ADR 0005).
     */
    routes.get(
        "/api/blobs/:id/content",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["blobs"],
                params: paramsSchema,
                querystring: blobContentQuerySchema,
                response: { 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request, reply) => {
            const url = await blobs.contentUrl(actorOf(request), request.params.id, request.query.containerId, {
                download: request.query.download
            });
            // 302 rather than 307: the follow-up is a GET whatever this request was, and the signature
            // already fixes the method the bucket will accept.
            return reply.redirect(url, 302);
        }
    );

    /**
     * The same signature the route above redirects to, handed over as JSON instead.
     *
     * A `fetch` follows a 302 happily; an `<img>` or an `<a download>` cannot, because neither can
     * carry the `Authorization` header — the access token is held in memory rather than in a cookie
     * (`lib/api.ts`), so nothing the browser initiates by itself is authenticated. Rather than move
     * the credential somewhere a navigation would send it, an authorised caller asks for the URL and
     * points the element at it. The ACL check is identical; only the shape of the answer differs.
     */
    routes.get(
        "/api/blobs/:id/link",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["blobs"],
                params: paramsSchema,
                querystring: blobContentQuerySchema,
                response: { 200: blobLinkSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => {
            const url = await blobs.contentUrl(actorOf(request), request.params.id, request.query.containerId, {
                download: request.query.download
            });
            return { url, expiresAt: new Date(Date.now() + app.config.S3_PRESIGN_TTL * 1000).toISOString() };
        }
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
