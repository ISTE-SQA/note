import {
    apiErrorSchema,
    idSchema,
    notificationCountSchema,
    notificationEmitRequestSchema,
    notificationListQuerySchema,
    notificationListResponseSchema,
    notificationMuteSchema,
    notificationMutesSchema,
    notificationReadRequestSchema,
    notificationSchema,
    viewGroupCreateRequestSchema,
    viewGroupReorderRequestSchema,
    viewGroupSchema,
    viewGroupUpdateRequestSchema
} from "@note/protocol";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { NotificationActor } from "./notifications.js";

const idParam = z.object({ id: idSchema });

/**
 * The shell's own routes: view groups (Note.md §6.1, §6.3) and notifications (§9).
 *
 * They share a file because they share a subject — the state of one person's shell — and neither is
 * big enough to be worth its own registration. Everything here is scoped to the caller's account,
 * which is why almost nothing in it consults `AclService`: the exception is emitting, where the
 * *recipient's* permission on a container is the whole question.
 */
export async function registerShellRoutes(app: FastifyInstance): Promise<void> {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    // --- view groups --------------------------------------------------------------------------------

    routes.get(
        "/api/view-groups",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["shell"],
                response: { 200: z.array(viewGroupSchema), 401: apiErrorSchema }
            }
        },
        async (request) => app.viewGroups.list(request.principal!.userId)
    );

    routes.post(
        "/api/view-groups",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["shell"],
                body: viewGroupCreateRequestSchema,
                response: { 201: viewGroupSchema, 400: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request, reply) => {
            const group = await app.viewGroups.create(request.principal!.userId, request.body);
            return reply.status(201).send(group);
        }
    );

    routes.patch(
        "/api/view-groups/:id",
        {
            preHandler: app.requireUser,
            /**
             * Layout writes arrive on a debounce while somebody drags a splitter, so this is the one
             * route in the shell that a single user hits repeatedly per minute by design. The limit is
             * generous enough not to notice that and low enough to stop a runaway client.
             */
            config: { rateLimit: { max: 600, timeWindow: "1 minute" } },
            schema: {
                tags: ["shell"],
                params: idParam,
                body: viewGroupUpdateRequestSchema,
                response: { 200: viewGroupSchema, 400: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => app.viewGroups.update(request.principal!.userId, request.params.id, request.body)
    );

    routes.delete(
        "/api/view-groups/:id",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["shell"],
                params: idParam,
                response: { 204: z.null(), 404: apiErrorSchema }
            }
        },
        async (request, reply) => {
            await app.viewGroups.remove(request.principal!.userId, request.params.id);
            return reply.status(204).send(null);
        }
    );

    routes.post(
        "/api/view-groups/:id/reorder",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["shell"],
                params: idParam,
                body: viewGroupReorderRequestSchema,
                response: { 200: viewGroupSchema, 400: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => app.viewGroups.reorder(request.principal!.userId, request.params.id, request.body.afterId)
    );

    // --- notifications ------------------------------------------------------------------------------

    routes.get(
        "/api/notifications",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["shell"],
                querystring: notificationListQuerySchema,
                response: { 200: notificationListResponseSchema, 401: apiErrorSchema }
            }
        },
        async (request) => app.notifications.list(request.principal!.userId, request.query)
    );

    /**
     * The emit API of §9. `requireUserOrService`, because the intended caller is a plugin's backend
     * with its own scoped token — and the two credentials mean very different things here, which is
     * what {@link NotificationActor} carries into the service: a user may only notify itself, a
     * service must name a container it owns and a recipient who can read it.
     *
     * A muted notification answers 204. The emitter is told the call succeeded, because it did; what
     * somebody has chosen not to hear is not the emitter's business.
     */
    routes.post(
        "/api/notifications",
        {
            preHandler: app.requireUserOrService,
            config: { rateLimit: { max: 120, timeWindow: "1 minute" } },
            schema: {
                tags: ["shell"],
                body: notificationEmitRequestSchema,
                response: {
                    201: notificationSchema,
                    204: z.null(),
                    400: apiErrorSchema,
                    403: apiErrorSchema,
                    404: apiErrorSchema
                }
            }
        },
        async (request, reply) => {
            const actor: NotificationActor = request.service
                ? { kind: "service", service: request.service }
                : { kind: "user", userId: request.principal!.userId };
            const notification = await app.notifications.emit(actor, request.body);
            return notification ? reply.status(201).send(notification) : reply.status(204).send(null);
        }
    );

    routes.post(
        "/api/notifications/read",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["shell"],
                body: notificationReadRequestSchema,
                response: { 200: notificationCountSchema, 400: apiErrorSchema }
            }
        },
        async (request) => ({
            unreadCount: await app.notifications.markRead(request.principal!.userId, request.body)
        })
    );

    routes.get(
        "/api/notifications/mutes",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["shell"],
                response: { 200: z.array(notificationMuteSchema), 401: apiErrorSchema }
            }
        },
        async (request) => app.notifications.mutes(request.principal!.userId)
    );

    routes.put(
        "/api/notifications/mutes",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["shell"],
                body: notificationMutesSchema,
                response: { 200: z.array(notificationMuteSchema), 400: apiErrorSchema }
            }
        },
        async (request) => app.notifications.setMutes(request.principal!.userId, request.body.mutes)
    );

    /**
     * Empties the centre: a DELETE on the collection rather than on a list of ids, because the centre
     * is paged and a client can only name the rows it has scrolled to. Answers 0, always.
     */
    routes.delete(
        "/api/notifications",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["shell"],
                response: { 200: notificationCountSchema, 401: apiErrorSchema }
            }
        },
        async (request) => ({
            unreadCount: await app.notifications.clear(request.principal!.userId)
        })
    );

    routes.delete(
        "/api/notifications/:id",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["shell"],
                params: idParam,
                response: { 200: notificationCountSchema, 404: apiErrorSchema }
            }
        },
        async (request) => ({
            unreadCount: await app.notifications.remove(request.principal!.userId, request.params.id)
        })
    );
}
