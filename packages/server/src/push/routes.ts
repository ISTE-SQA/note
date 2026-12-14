import {
    apiErrorSchema,
    idSchema,
    pushDeviceListSchema,
    pushDeviceRegisterRequestSchema,
    pushRegistrationSchema
} from "@note/protocol";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";

/**
 * A phone's registration for pushed notifications (ADR 0211). Scoped to the caller like the rest of
 * the shell's own routes, and a user's session only: the key that comes back opens every push this
 * account is sent, so a plugin service has no business asking for it.
 */
export async function registerPushRoutes(app: FastifyInstance): Promise<void> {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.get(
        "/api/push/devices",
        {
            preHandler: app.requireUser,
            schema: { tags: ["push"], response: { 200: pushDeviceListSchema, 401: apiErrorSchema } }
        },
        async (request) => ({
            devices: await app.push.list(request.principal!.userId),
            delivering: app.push.delivering
        })
    );

    routes.post(
        "/api/push/devices",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["push"],
                body: pushDeviceRegisterRequestSchema,
                response: { 200: pushRegistrationSchema, 400: apiErrorSchema, 401: apiErrorSchema }
            }
        },
        async (request) => app.push.register(request.principal!.userId, request.principal!.familyId, request.body)
    );

    routes.delete(
        "/api/push/devices/:id",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["push"],
                params: z.object({ id: idSchema }),
                response: { 204: z.null(), 404: apiErrorSchema }
            }
        },
        async (request, reply) => {
            await app.push.remove(request.principal!.userId, request.params.id);
            return reply.status(204).send(null);
        }
    );
}
