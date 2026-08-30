import { apiErrorSchema, apiTokenListSchema, createTokenSchema, createdTokenSchema } from "@note/protocol";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";

/**
 * Personal access tokens (ADR 0100), managed by the person they belong to.
 *
 * Everybody may have them, which is why this is not under `requireAdmin`: the scopes are what decide
 * what a token can do, and one of them happens to need an administrator. Making the *section* admin
 * only would mean a member could never hold a `releases:read` token, which is a credential there is
 * no reason to withhold.
 *
 * Every route here is scoped to the caller's own tokens by the query, not by a check — there is no
 * route that takes somebody else's user id, so there is nothing to get wrong.
 */
export async function registerTokenRoutes(app: FastifyInstance): Promise<void> {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.get(
        "/api/tokens",
        {
            preHandler: app.requireUser,
            schema: { tags: ["tokens"], response: { 200: apiTokenListSchema, 401: apiErrorSchema } }
        },
        async (request) => ({ tokens: await app.apiTokens.list(request.principal!.userId) })
    );

    routes.post(
        "/api/tokens",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["tokens"],
                body: createTokenSchema,
                response: { 200: createdTokenSchema, 400: apiErrorSchema, 403: apiErrorSchema }
            }
        },
        async (request) => app.apiTokens.create(request.principal!.userId, request.principal!.role, request.body)
    );

    routes.delete(
        "/api/tokens/:id",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["tokens"],
                params: z.object({ id: z.uuid() }),
                response: { 204: z.null(), 401: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request, reply) => {
            await app.apiTokens.revoke(request.principal!.userId, request.params.id);
            return reply.code(204).send(null);
        }
    );
}
