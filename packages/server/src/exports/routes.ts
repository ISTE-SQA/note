import { apiErrorSchema, exportJobSchema, idSchema, mimeTypeSchema } from "@note/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { constantTimeEquals } from "../auth/tokens.js";
import { badRequest, forbidden, unauthorized } from "../http/errors.js";
import { addressAllowed } from "../http/ip-allowlist.js";

const paramsSchema = z.object({ id: idSchema });

/** What the render service is told about a job. Internal: deliberately not part of `@note/protocol`. */
const renderJobDetailsSchema = z.object({
    jobId: idSchema,
    containerId: idSchema,
    mimeType: mimeTypeSchema,
    url: z.url(),
    token: z.string()
});

const renderFailureSchema = z.object({
    error: z.string().min(1).max(2000)
});

/**
 * Export requests and the render service's internal callbacks.
 *
 * The user-facing half is two routes and no rendering: asking for an export is a job, not a response,
 * because the work happens in another process with a browser in it and "must work with no client
 * attached". The internal half is the render service reporting back.
 */
export async function registerExportRoutes(app: FastifyInstance): Promise<void> {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const exports = app.exportService;

    routes.get(
        "/api/exports/:id",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["exports"],
                params: paramsSchema,
                response: { 200: exportJobSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => exports.get(request.principal!.userId, request.params.id)
    );

    await app.register(internalRenderRoutes);
}

/** The `onRequest` hook every render callback runs behind. */
type RenderServiceGuard = (request: FastifyRequest) => Promise<void>;

/**
 * The shared secret the render service authenticates with (ADR 0006). It is not a user and holds
 * no ACL: it may report the outcome of a job the platform itself created, and nothing else. This is
 * the `onRequest` hook of the three callbacks: the caller's address first, then the bearer secret.
 *
 * `onRequest` and not `preHandler` (security review 2026-12-14, L20): a preHandler runs after the
 * body has been parsed, and the result route's body is a buffered file of up to `MAX_UPLOAD_BYTES` —
 * so anyone who could reach the listener made this process hold 256 MiB before being told no.
 */
function renderServiceGuard(app: FastifyInstance): RenderServiceGuard {
    const secret = app.config.RENDER_SERVICE_TOKEN;
    const allowedAddresses = app.config.RENDER_SERVICE_ALLOWED_IPS;
    // Named, because the route catalogue's test tells this guard apart from every other by its name:
    // it is a local function rather than a decoration, so there is no instance property to compare.
    const requireRenderService = async (request: FastifyRequest): Promise<void> => {
        // Where the call came from, before what it presents. These routes live on the same listener
        // as the rest of the API, and the one below hands back a token scoped to somebody's
        // container — so an operator who can say which network the renderer runs in should be able
        // to, and a leaked secret is then not enough on its own. An empty list allows every address,
        // which is the development and end-to-end case.
        if (!addressAllowed(request.ip, allowedAddresses)) {
            request.log.warn({ ip: request.ip }, "refused a render callback from an address outside the allowlist");
            // The same answer a bad token gets. Whether the secret was right is not something an
            // address that may not call at all is entitled to learn.
            throw forbidden("Invalid render service token");
        }
        const header = request.headers.authorization;
        const token = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
        if (!token) {
            throw unauthorized("Missing render service token");
        }
        // An unset secret refuses everything. The alternative — an empty secret matching an empty
        // header — would turn a missing environment variable into an open callback endpoint.
        if (secret.length === 0 || !constantTimeEquals(token, secret)) {
            throw forbidden("Invalid render service token");
        }
    };
    return requireRenderService;
}

/**
 * The render service's callbacks, in their own encapsulated context so that the raw body parser
 * registered below applies to these three routes and to nothing else in the application.
 */
async function internalRenderRoutes(app: FastifyInstance): Promise<void> {
    /**
     * The rendered file arrives as `application/octet-stream` rather than base64 in JSON: a PDF is
     * megabytes, and base64 would cost a third more of them plus two more copies in memory on each
     * side. Its type is not read from the request — the export service stores it as the MIME type the
     * job asked for, so the bytes are what the platform requested rather than what the renderer
     * claims. That rule survives a plugin-produced export unchanged: the container type declared the
     * type by offering it, and the job recorded that offer.
     */
    app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_request, body, done) => {
        done(null, body);
    });

    const requireRenderService = renderServiceGuard(app);

    registerRenderJobDetailsRoute(app, requireRenderService);
    registerRenderResultRoute(app, requireRenderService);
    registerRenderFailureRoute(app, requireRenderService);
}

/** `GET /api/internal/render/jobs/:id`: what the render service needs to render one job. */
function registerRenderJobDetailsRoute(app: FastifyInstance, requireRenderService: RenderServiceGuard): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const exports = app.exportService;
    routes.get(
        "/api/internal/render/jobs/:id",
        {
            onRequest: requireRenderService,
            schema: {
                tags: ["internal"],
                params: paramsSchema,
                response: { 200: renderJobDetailsSchema, 401: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => exports.renderDetails(request.params.id)
    );
}

/** `POST /api/internal/render/jobs/:id/result`: the rendered bytes, which complete the job. */
function registerRenderResultRoute(app: FastifyInstance, requireRenderService: RenderServiceGuard): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const exports = app.exportService;
    routes.post(
        "/api/internal/render/jobs/:id/result",
        {
            onRequest: requireRenderService,
            // The global limit is a megabyte, which a rendered page passes without trying. This is the
            // same ceiling any other upload has (`MAX_UPLOAD_BYTES`), applied to the one route in the
            // application whose body is a file rather than a document.
            bodyLimit: app.config.MAX_UPLOAD_BYTES,
            schema: {
                tags: ["internal"],
                params: paramsSchema,
                response: { 200: exportJobSchema, 400: apiErrorSchema, 401: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => {
            const body = request.body;
            if (!Buffer.isBuffer(body) || body.byteLength === 0) {
                throw badRequest("Expected the rendered bytes as application/octet-stream");
            }
            return exports.complete(request.params.id, new Uint8Array(body));
        }
    );
}

/** `POST /api/internal/render/jobs/:id/failure`: the render could not produce a file. */
function registerRenderFailureRoute(app: FastifyInstance, requireRenderService: RenderServiceGuard): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const exports = app.exportService;
    routes.post(
        "/api/internal/render/jobs/:id/failure",
        {
            onRequest: requireRenderService,
            schema: {
                tags: ["internal"],
                params: paramsSchema,
                body: renderFailureSchema,
                response: { 200: exportJobSchema, 401: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => exports.fail(request.params.id, request.body.error)
    );
}
