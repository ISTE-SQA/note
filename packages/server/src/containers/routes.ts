import {
    apiErrorSchema,
    childrenQuerySchema,
    containerAclSchema,
    containerPageSchema,
    containerSchema,
    copyContainerRequestSchema,
    createContainerRequestSchema,
    idSchema,
    moveContainerRequestSchema,
    setAclRequestSchema,
    updateContainerRequestSchema
} from "@note/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Actor } from "../auth/principal.js";

const paramsSchema = z.object({ id: idSchema });

/**
 * The acting principal for a container operation. `requireUserOrService` sets exactly one of the two,
 * so this is total — and it is the only place the two credentials are told apart in this file, which
 * is what keeps every handler below a single code path with a single guard behind it (CLAUDE.md §4.2).
 */
function actorOf(request: FastifyRequest): Actor {
    return request.service ? { service: request.service } : request.principal!.userId;
}

export async function registerContainerRoutes(app: FastifyInstance): Promise<void> {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const containers = app.containerService;
    const acl = app.aclService;

    routes.get(
        "/api/containers/roots",
        {
            preHandler: app.requireUser,
            schema: { tags: ["containers"], response: { 200: z.array(containerSchema) } }
        },
        async (request) => containers.roots(request.principal!.userId)
    );

    routes.get(
        "/api/containers/:id",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                response: { 200: containerSchema, 404: apiErrorSchema }
            }
        },
        async (request) => containers.get(actorOf(request), request.params.id)
    );

    routes.get(
        "/api/containers/:id/children",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                querystring: childrenQuerySchema,
                response: { 200: containerPageSchema, 404: apiErrorSchema }
            }
        },
        async (request) =>
            containers.children(actorOf(request), request.params.id, {
                after: request.query.after,
                limit: request.query.limit,
                includeDeleted: request.query.includeDeleted
            })
    );

    /**
     * The §5 text projection of a container, from the server's own copy of its CRDT (Note.md D2) —
     * what the agent reads and what search will tokenise. `view` is enough: it is the same content the
     * container itself discloses, in a plainer shape.
     */
    routes.get(
        "/api/containers/:id/text",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                response: { 200: z.object({ text: z.string() }), 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => ({ text: await app.documentProjection.text(actorOf(request), request.params.id) })
    );

    routes.post(
        "/api/containers",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                body: createContainerRequestSchema,
                response: { 201: containerSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request, reply) => {
            const container = await containers.create(actorOf(request), request.body);
            return reply.status(201).send(container);
        }
    );

    routes.patch(
        "/api/containers/:id",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                body: updateContainerRequestSchema,
                response: { 200: containerSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => containers.update(actorOf(request), request.params.id, request.body)
    );

    routes.post(
        "/api/containers/:id/move",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                body: moveContainerRequestSchema,
                response: { 200: containerSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => containers.move(actorOf(request), request.params.id, request.body)
    );

    routes.post(
        "/api/containers/:id/copy",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                body: copyContainerRequestSchema,
                response: { 201: containerSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request, reply) => {
            const created = await containers.copy(actorOf(request), request.params.id, request.body);
            return reply.code(201).send(created);
        }
    );

    routes.delete(
        "/api/containers/:id",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                response: { 204: z.null(), 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request, reply) => {
            await containers.remove(actorOf(request), request.params.id);
            return reply.status(204).send(null);
        }
    );

    routes.post(
        "/api/containers/:id/restore",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                response: { 200: containerSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => containers.restore(actorOf(request), request.params.id)
    );

    // --- sharing ------------------------------------------------------------------------------------

    routes.get(
        "/api/containers/:id/acl",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                response: { 200: containerAclSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => {
            // Seeing who else has access is itself a disclosure, so it needs admin on the container.
            await acl.require(request.principal!.userId, request.params.id, "admin");
            const row = await containers.row(request.params.id);
            const [own, inherited] = await Promise.all([
                acl.listGrants(request.params.id),
                row.inheritAcl ? acl.listInheritedGrants(request.params.id) : Promise.resolve([])
            ]);
            return {
                inherit: row.inheritAcl,
                grants: own.map((grant) => ({
                    id: grant.id,
                    containerId: grant.containerId,
                    subjectType: grant.subjectType,
                    subjectId: grant.subjectId,
                    level: grant.level,
                    createdAt: grant.createdAt.toISOString()
                })),
                inherited: inherited.map((grant) => ({
                    id: grant.id,
                    containerId: grant.container_id,
                    subjectType: grant.subject_type,
                    subjectId: grant.subject_id,
                    level: grant.level,
                    createdAt: new Date(grant.created_at).toISOString()
                }))
            };
        }
    );

    routes.put(
        "/api/containers/:id/acl",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                body: setAclRequestSchema,
                response: { 204: z.null(), 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request, reply) => {
            const userId = request.principal!.userId;
            await acl.require(userId, request.params.id, "admin");
            if (request.body.inherit !== undefined) {
                await acl.setInherit(request.params.id, request.body.inherit);
            }
            if (request.body.grants) {
                await acl.replaceGrants(request.params.id, userId, request.body.grants);
            }
            const row = await containers.row(request.params.id);
            // Anyone subscribed has to re-evaluate: a revoked grant must close their subscription.
            containers.emit({ containerId: row.id, parentId: row.parentId, change: "aclChanged" });
            return reply.status(204).send(null);
        }
    );

    // --- container types ------------------------------------------------------------------------------

    const typeSchema = z.object({
        type: z.string(),
        pluginId: z.string(),
        label: z.string(),
        icon: z.string(),
        requiresConfiguration: z.boolean(),
        structural: z.boolean(),
        // Sent so the client can answer "what may be put here" for every level of the tree from one
        // listing, instead of a request per menu. The filtering it does with these is cosmetic:
        // `assertCreatableIn` on the create and move routes is what actually decides.
        creatableIn: z.array(z.string()),
        contains: z.array(z.string()),
        offered: z.boolean(),
        referencable: z.boolean(),
        copyable: z.boolean()
    });

    routes.get(
        "/api/container-types",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["containers"],
                querystring: z.object({ parentType: z.string().optional() }),
                response: { 200: z.array(typeSchema) }
            }
        },
        async (request) => {
            const descriptors = request.query.parentType
                ? await app.containerTypes.creatableIn(request.query.parentType)
                : await app.containerTypes.knownTypes();
            return descriptors.map((descriptor) => ({
                type: descriptor.type,
                pluginId: descriptor.pluginId,
                label: descriptor.label,
                icon: descriptor.icon,
                requiresConfiguration: descriptor.requiresConfiguration,
                structural: descriptor.structural,
                creatableIn: descriptor.creatableIn,
                contains: descriptor.contains,
                offered: descriptor.offered,
                referencable: descriptor.referencable,
                copyable: descriptor.copyable
            }));
        }
    );
}
