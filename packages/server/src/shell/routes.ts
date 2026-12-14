import {
    apiErrorSchema,
    idSchema,
    notificationCountSchema,
    notificationListQuerySchema,
    notificationListResponseSchema,
    notificationMuteSchema,
    notificationMutesSchema,
    notificationReadRequestSchema,
    notificationSourceSchema,
    viewGroupCreateRequestSchema,
    viewGroupReorderRequestSchema,
    viewGroupSchema,
    viewGroupUpdateRequestSchema
} from "@note/protocol";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";

const idParam = z.object({ id: idSchema });

/**
 * The shell's own routes: view groups and notifications.
 *
 * They share a file because they share a subject — the state of one person's shell — and neither is
 * big enough to be worth its own registration. Everything here is scoped to the caller's account,
 * which is why nothing in it consults `AclService`.
 */
export async function registerShellRoutes(app: FastifyInstance): Promise<void> {
    registerViewGroupCollectionRoutes(app);
    registerViewGroupItemRoutes(app);
    registerViewGroupReorderRoute(app);
    registerNotificationCentreRoutes(app);
    registerNotificationChoiceRoutes(app);
    registerNotificationMuteAndClearRoutes(app);
}

// --- view groups --------------------------------------------------------------------------------
//
// Every write says `readChanged` to this person's other windows and devices (ADR 0135): the
// listing is a launch read the desktop copy answers without asking, and this is how it hears.

/** Listing and creating view groups. */
function registerViewGroupCollectionRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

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
            app.notify.readChanged(request.principal!.userId, "viewGroups");
            return reply.status(201).send(group);
        }
    );
}

/** Updating and deleting one view group; each write tells the person's other windows. */
function registerViewGroupItemRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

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
        async (request) => {
            const group = await app.viewGroups.update(request.principal!.userId, request.params.id, request.body);
            app.notify.readChanged(request.principal!.userId, "viewGroups");
            return group;
        }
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
            app.notify.readChanged(request.principal!.userId, "viewGroups");
            return reply.status(204).send(null);
        }
    );
}

/** `POST /api/view-groups/:id/reorder`: moving one view group; tells the person's other windows. */
function registerViewGroupReorderRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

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
        async (request) => {
            const group = await app.viewGroups.reorder(
                request.principal!.userId,
                request.params.id,
                request.body.afterId
            );
            app.notify.readChanged(request.principal!.userId, "viewGroups");
            return group;
        }
    );
}

// --- notifications ------------------------------------------------------------------------------

/** The notification centre, and marking read. */
function registerNotificationCentreRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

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

    // No `POST` here (ADR 0053): a workflow's `notify` step is the only emitter and it calls the
    // service in-process, so there is nothing for a plugin or a browser to reach.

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
}

/** The mutes a person has set, and the sources they can choose between. */
function registerNotificationChoiceRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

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

    /** The workflows this person can read, which are everything that could notify them (ADR 0053). */
    routes.get(
        "/api/notifications/sources",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["shell"],
                response: { 200: z.array(notificationSourceSchema), 401: apiErrorSchema }
            }
        },
        async (request) => app.notifications.sources(request.principal!.userId)
    );
}

/** Setting mutes, and emptying the centre or removing one notification. */
function registerNotificationMuteAndClearRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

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
        async (request) => {
            const userId = request.principal!.userId;
            const mutes = await app.notifications.setMutes(userId, request.body.mutes);
            // The person's other windows and devices show the switches they had loaded otherwise.
            app.notify.mutesChanged(userId, mutes);
            return mutes;
        }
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
