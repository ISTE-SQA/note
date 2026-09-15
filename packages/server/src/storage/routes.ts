import { accountStorageSchema, apiErrorSchema } from "@note/protocol";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";

/**
 * What the signed-in account stores on this server (ADR 0163).
 *
 * Only ever one's own: the figures are a fact about somebody's content, and an administrator who
 * needs the instance's totals has the database. Nothing here takes an account id.
 */
export async function registerStorageRoutes(app: FastifyInstance): Promise<void> {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.get(
        "/api/storage",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["storage"],
                response: { 200: accountStorageSchema, 401: apiErrorSchema }
            }
        },
        async (request) => app.storage.read(request.principal!.userId)
    );
}
