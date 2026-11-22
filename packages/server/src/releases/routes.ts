import {
    apiErrorSchema,
    desktopReleaseListSchema,
    desktopReleaseSchema,
    releaseChannelFile,
    releasePlatformSchema,
    releaseUploadRequestSchema,
    releaseUploadTicketSchema
} from "@note/protocol";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { registerRawBodyScope } from "../http/raw-body.js";

/**
 * Desktop releases (ADR 0101): published with a token, read by everybody signed in.
 *
 * The asymmetry is the same one the instance settings have, for the same reason. **Publishing** is a
 * decision about what every desktop client on this instance will be upgraded to, so it needs the
 * `releases:write` scope and an administrator behind it. **Reading** is a person wanting the app on
 * their second machine, or their app asking whether it is out of date — so it needs a session and
 * nothing more.
 *
 * Nothing here is public. An installer is not secret, but this instance is: an unauthenticated
 * download endpoint would tell anybody who found the hostname that there is a Note here and what
 * version it runs, which is the first half of an exploit for a version they can then look up.
 */
export async function registerReleaseRoutes(app: FastifyInstance): Promise<void> {
    registerReleaseListRoute(app);
    registerUpdateFeedRoute(app);
    registerReleaseTicketRoute(app);
    await registerReleaseArtifactRoute(app);
}

/** `GET /api/desktop/releases`: the latest release of each platform, for anybody signed in. */
function registerReleaseListRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const releases = app.releases;

    routes.get(
        "/api/desktop/releases",
        {
            preHandler: app.requireUser,
            schema: { tags: ["releases"], response: { 200: desktopReleaseListSchema, 401: apiErrorSchema } }
        },
        async () => ({ releases: await releases.latestPerPlatform() })
    );
}

/** `GET /api/desktop/updates/:platform/:file`: the electron-updater feed and the artefacts it names. */
function registerUpdateFeedRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const releases = app.releases;

    /**
     * The update feed, exactly as electron-updater's generic provider expects to find it: a channel
     * file at a fixed name, naming an artefact that sits beside it.
     *
     * Served as `text/yaml` and stored verbatim — electron-builder wrote it, and rewriting it here
     * would mean this server having an opinion about a format whose only reader is the updater.
     */
    routes.get(
        "/api/desktop/updates/:platform/:file",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["releases"],
                params: z.object({ platform: releasePlatformSchema, file: z.string() })
                // No success schema on purpose: one branch answers YAML and the other answers a
                // stream of an installer, and a serialiser in front of either would buffer it.
            }
        },
        async (request, reply) => {
            const { platform, file } = request.params;
            if (file === releaseChannelFile[platform]) {
                const channel = await releases.channelFor(platform);
                return reply.type("text/yaml; charset=utf-8").send(channel);
            }
            const artifact = await releases.open(platform, file);
            return reply
                .type(artifact.contentType)
                .header("content-length", String(artifact.size))
                .header("content-disposition", `attachment; filename="${file}"`)
                .send(artifact.body);
        }
    );
}

/** `POST /api/desktop/releases`: a release described, answered with a ticket to upload it by. */
function registerReleaseTicketRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const releases = app.releases;

    /**
     * Describe a release, and get a ticket to send it with.
     *
     * Two calls rather than one multipart, matching the blob upload (ADR 0005): the metadata is
     * validated and signed here, and the PUT that follows carries nothing but bytes. Nothing durable
     * is written yet, so an upload that dies half way leaves no row claiming a release that cannot be
     * downloaded.
     */
    routes.post(
        "/api/desktop/releases",
        {
            preHandler: app.requireTokenScope("releases:write"),
            schema: {
                tags: ["releases"],
                body: releaseUploadRequestSchema,
                response: {
                    201: releaseUploadTicketSchema,
                    400: apiErrorSchema,
                    401: apiErrorSchema,
                    403: apiErrorSchema
                }
            }
        },
        async (request, reply) => reply.code(201).send(await releases.issueTicket(request.token!.userId, request.body))
    );
}

/** `PUT /api/desktop/releases/artifact`: a ticket's bytes, streamed in its own parser scope. */
async function registerReleaseArtifactRoute(app: FastifyInstance): Promise<void> {
    const releases = app.releases;

    /**
     * The bytes.
     *
     * Its own encapsulated scope for one line, and for the reason `blobs/routes.ts` gives at length:
     * Fastify's built-in parsers assemble a body before the handler runs, which for a 200 MB
     * installer is 200 MB of this process. Removing them and declining to parse is what makes the
     * upload a stream.
     */
    await registerRawBodyScope(app, (scope) => {
        scope.withTypeProvider<ZodTypeProvider>().put(
            "/api/desktop/releases/artifact",
            {
                preHandler: app.requireTokenScope("releases:write"),
                schema: {
                    tags: ["releases"],
                    querystring: z.object({ ticket: z.string() }),
                    response: {
                        201: desktopReleaseSchema,
                        400: apiErrorSchema,
                        401: apiErrorSchema,
                        403: apiErrorSchema
                    }
                }
            },
            async (request, reply) =>
                reply.code(201).send(await releases.receive(request.token!.userId, request.query.ticket, request.raw))
        );
    });
}
