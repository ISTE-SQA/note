import { apiErrorSchema, instanceSettingsSchema, instanceSettingsUpdateSchema } from "@note/protocol";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";

/**
 * The instance's own settings (ADR 0065): read by everybody, written by an administrator.
 *
 * The asymmetry is the point. A policy that decides whether a search reaches somebody else's server
 * has to be **readable** by the shell that draws that search, or the panel can only find out by
 * asking and being refused — which reads as "the mail server is down" rather than as "this instance
 * does not do that". It has to be **writable** by an administrator only, because it is a decision
 * about everybody's traffic and not a preference.
 *
 * Nothing here is secret: it is a handful of booleans about what this deployment permits, and
 * everyone signed in is already subject to them.
 */
export async function registerInstanceRoutes(app: FastifyInstance): Promise<void> {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.get(
        "/api/instance/settings",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["instance"],
                response: { 200: instanceSettingsSchema, 401: apiErrorSchema }
            }
        },
        async () => app.instanceSettings.read()
    );

    routes.patch(
        "/api/instance/settings",
        {
            preHandler: app.requireAdmin,
            schema: {
                tags: ["instance"],
                body: instanceSettingsUpdateSchema,
                response: { 200: instanceSettingsSchema, 400: apiErrorSchema, 403: apiErrorSchema }
            }
        },
        async (request) => app.instanceSettings.update(request.principal!.userId, request.body)
    );
}
