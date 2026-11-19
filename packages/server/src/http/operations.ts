import {
    apiErrorSchema,
    blobSchema,
    childrenQuerySchema,
    containerMirrorResponseSchema,
    containerPageSchema,
    containerSchema,
    containerSearchResponseSchema,
    containerSharingSchema,
    embedCheckSchema,
    exportJobSchema,
    pluginRpcResponseSchema,
    purgeResultSchema,
    readContainersResponseSchema,
    readContentResponseSchema,
    readContentsResponseSchema,
    routes,
    secretStatusSchema,
    shareOverviewSchema,
    trashPageSchema,
    containerMirrorRequestSchema,
    containerSearchQuerySchema,
    containersQuerySchema,
    contentsQuerySchema,
    CONTENTS_LIMIT,
    copyContainerRequestSchema,
    createContainerRequestSchema,
    createExportRequestSchema,
    embedCheckQuerySchema,
    idSchema,
    moveContainerRequestSchema,
    permissionAtLeast,
    pluginRpcRequestSchema,
    setAclRequestSchema,
    trashQuerySchema,
    updateContainerRequestSchema,
    type SocketOp
} from "@note/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from "fastify";
import { z, type ZodType } from "zod";
import type { Actor } from "../auth/principal.js";
import { IdempotencyStore } from "../plugins/idempotency.js";
import { forbidden } from "./errors.js";

/**
 * Every container operation a person makes, **once**, for both transports (ADR 0138).
 *
 * ### Why this exists
 *
 * The socket carries the container operations and HTTP carries them too — for the plugin services,
 * the scripts and the tests, which are not browsers and have no socket. Two transports answering one
 * question is two places for the answer to drift, so neither owns it: the HTTP route and the socket
 * registry (`ws/requests.ts`) both read their schemas from the entry here and both call its `run`.
 *
 * What stays the transport's own is everything a transport is: authentication (a bearer per request,
 * or a socket authenticated once at hello), rate limits, entity tags and compression on HTTP
 * (`http/transport.ts`) and their socket equivalents in `ws/requests.ts`, and the render token's
 * narrowing (`auth/plugin.ts` for HTTP, `ws/requests.ts` for the socket).
 *
 * **The ACL is not here either, and must never be.** Every `run` calls a service that takes the actor
 * and checks it (CLAUDE.md §4.2) — a handler here that checked nothing would be checked by nothing on
 * either transport.
 *
 * ### What an entry is
 *
 * `params`, `query` and `body` are the route's schemas — the same objects, so a route built from an
 * entry validates exactly as the socket does. `run` answers with the status the route has always
 * answered with (201 for a create, 204 for a delete) and the JSON it sends.
 */

export interface Answer {
    status: number;
    body?: unknown;
}

export interface OperationInput<P = unknown, Q = unknown, B = unknown> {
    params: P;
    query: Q;
    body: B;
    /** The caller's `Idempotency-Key`, for the one operation here that honours it. */
    idempotencyKey?: string | undefined;
}

export interface Operation {
    readonly params: ZodType | undefined;
    readonly query: ZodType | undefined;
    readonly body: ZodType | undefined;
    /**
     * The answer's schema by status — what the route has always declared. Both transports encode a
     * successful answer through it (`fastify-type-provider-zod` does it for HTTP, `ws/requests.ts` for
     * the socket), so a field the schema drops is dropped on both and a codec encodes on both.
     */
    readonly responses: Readonly<Record<number, ZodType>>;
    /** Whether the route takes plugin services as well as people. Decides the actor on HTTP. */
    readonly services: boolean;
    run(app: FastifyInstance, actor: Actor, input: OperationInput): Promise<Answer>;
}

const containerParams = z.object({ id: idSchema });
/** Plugin ids are reverse-DNS strings, not UUIDs. */
const pluginParams = z.object({ id: z.string().min(1).max(200) });

function operation<
    P extends ZodType = ZodType<undefined>,
    Q extends ZodType = ZodType<undefined>,
    B extends ZodType = ZodType<undefined>
>(spec: {
    params?: P;
    query?: Q;
    body?: B;
    responses: Record<number, ZodType>;
    services?: boolean;
    run(
        app: FastifyInstance,
        actor: Actor,
        input: OperationInput<z.output<P>, z.output<Q>, z.output<B>>
    ): Promise<Answer>;
}): Operation {
    return {
        params: spec.params,
        query: spec.query,
        body: spec.body,
        responses: spec.responses,
        services: spec.services ?? false,
        run: spec.run as Operation["run"]
    };
}

/** The person behind an actor. Only reachable with a service on a route that does not take one. */
function personOf(actor: Actor): string {
    if (typeof actor !== "string") {
        throw forbidden("This operation is for a person, not a plugin service");
    }
    return actor;
}

const ok = (body: unknown): Answer => ({ status: 200, body });

/** A comma-separated list of ids, deduplicated and capped as every batched read is. */
function askedFor(list: string): string[] {
    return [...new Set(list.split(",").filter(Boolean))].slice(0, CONTENTS_LIMIT);
}

const idempotencyStores = new WeakMap<FastifyInstance, IdempotencyStore>();
/** What an idempotency record is *for*, so one key cannot answer for two different requests. */
const rpcRoute = "POST /api/plugins/:id/rpc";

export const operations: Record<SocketOp, Operation> = {
    // --- reads ----------------------------------------------------------------------------------------

    containerRoots: operation({
        responses: { 200: z.array(containerSchema) },
        run: async (app, actor) => ok(await app.containerService.roots(personOf(actor)))
    }),

    /**
     * What this account has shared and what has been shared with it (ADR 0112).
     *
     * Beside the roots deliberately: together they are everything the sidebar draws that it cannot
     * reach by descending from somewhere. A shared *root* is in `roots` because it is one; a shared
     * folder six levels inside somebody else's tree is here, because nothing else would ever list it.
     */
    containerShares: operation({
        responses: { 200: shareOverviewSchema },
        run: async (app, actor) => ok(await app.sharing.overview(personOf(actor)))
    }),

    /**
     * The trash: what this account deleted, newest first (ADR 0123).
     *
     * The third listing beside `roots` and `shares` that cannot be reached by descending from anywhere.
     * A static path under `/api/containers/`, which the router matches ahead of `:id`.
     *
     * **One entry per delete.** A folder of five hundred things is one row here, with the count beside
     * it, because a list of five hundred rows is not something anybody restores from.
     */
    containerTrash: operation({
        responses: { 200: trashPageSchema },
        query: trashQuerySchema,
        run: async (app, actor, { query }) =>
            ok(await app.trash.list(personOf(actor), { after: query.after, limit: query.limit }))
    }),

    container: operation({
        responses: { 200: containerSchema, 404: apiErrorSchema },
        params: containerParams,
        services: true,
        run: async (app, actor, { params }) => ok(await app.containerService.get(actor, params.id))
    }),

    containerChildren: operation({
        responses: { 200: containerPageSchema, 404: apiErrorSchema },
        params: containerParams,
        query: childrenQuerySchema,
        services: true,
        run: async (app, actor, { params, query }) =>
            ok(
                await app.containerService.children(actor, params.id, {
                    after: query.after,
                    limit: query.limit,
                    includeDeleted: query.includeDeleted,
                    query: query.query,
                    sort: query.sort,
                    dir: query.dir,
                    type: query.type
                })
            )
    }),

    /**
     * A page of **containers** by id, for a caller that has a list of ids and needs the rows.
     *
     * The counterpart of the batched body read below, and the same argument (ADR 0059): a search
     * panel draws twenty rows, and a plugin drawing its own — a chat message as a face and a time —
     * needs each hit's container. Twenty `get`s is twenty round trips to put one list up.
     *
     * A container this caller may not read is **left out** rather than reported, which is the rule
     * `children` follows: the answer must not disclose that an id exists.
     */
    containerBatch: operation({
        responses: { 200: readContainersResponseSchema, 400: apiErrorSchema },
        query: containersQuerySchema,
        services: true,
        run: async (app, actor, { query }) => {
            const ids = askedFor(query.ids);
            const items = await Promise.all(
                ids.map(async (id) => app.containerService.get(actor, id).catch(() => undefined))
            );
            return ok({ items: items.filter((item) => item !== undefined) });
        }
    }),

    /**
     * The markdown back out again, for a reader that will not edit it.
     *
     * The alternative is the CRDT socket, and for a mirrored transcript that is the wrong instrument:
     * a chat room with fifty messages would open fifty live documents to read text that only ever
     * changes when somebody else's server says it did. `/text` is not the same thing — that is the §5
     * plain-text projection, with the marks stripped out.
     */
    containerContent: operation({
        responses: { 200: readContentResponseSchema, 403: apiErrorSchema, 404: apiErrorSchema },
        params: containerParams,
        services: true,
        run: async (app, actor, { params }) => {
            const row = await app.containerService.row(params.id);
            return ok({ text: await app.contentWriter.read(actor, params.id, row.type) });
        }
    }),

    /**
     * The same, for a page of them.
     *
     * Forty messages of a chat room used to be forty of the request above — forty round trips and
     * forty permission checks to draw one screen, which is the whole of what "opening a room is slow"
     * measured. The work per container is identical; what this removes is the forty of everything
     * around it. Bounded, and the bound is the protocol's, so a caller cannot ask for a room.
     *
     * A query rather than a body, because this is a read; on the socket the ids are the same string.
     */
    containerContents: operation({
        responses: { 200: readContentsResponseSchema, 400: apiErrorSchema },
        query: contentsQuerySchema,
        services: true,
        run: async (app, actor, { query }) => {
            const ids = askedFor(query.ids);
            const items: { id: string; text: string }[] = [];
            // In batches rather than all at once: each of these opens a CRDT document, and a hundred
            // of them starting together would take the database pool for the length of the read.
            for (let index = 0; index < ids.length; index += 16) {
                const batch = await Promise.all(
                    ids.slice(index, index + 16).map(async (id) => {
                        const row = await app.containerService.row(id).catch(() => undefined);
                        if (!row) {
                            return undefined;
                        }
                        // A container this caller cannot read is left out, not reported — the same
                        // rule `children` follows, and for the same reason.
                        const text = await app.contentWriter.read(actor, id, row.type).catch(() => undefined);
                        return text === undefined ? undefined : { id, text };
                    })
                );
                items.push(...batch.filter((entry) => entry !== undefined));
            }
            return ok({ items });
        }
    }),

    /**
     * Whether `:id` may embed `?target` without closing a loop of embeds — asked *before* the embed is
     * written, by whatever is about to write it (a drop, a slash command, the agent). See
     * `DocumentProjection.canEmbed` for why this cannot be answered by the client alone: the embed
     * graph is a DAG spanning containers it may not have loaded, and half of it may not be readable
     * by this user at all.
     */
    containerCanEmbed: operation({
        responses: { 200: embedCheckSchema, 403: apiErrorSchema, 404: apiErrorSchema },
        params: containerParams,
        query: embedCheckQuerySchema,
        services: true,
        run: async (app, actor, { params, query }) =>
            ok({ allowed: await app.documentProjection.canEmbed(actor, params.id, query.target) })
    }),

    containerBlobs: operation({
        responses: { 200: z.array(blobSchema), 403: apiErrorSchema, 404: apiErrorSchema },
        params: containerParams,
        services: true,
        run: async (app, actor, { params }) => ok(await app.blobService.listForContainer(actor, params.id))
    }),

    /**
     * Who reaches this container, for the sharing dialog. Readable by anybody who can read it —
     * see `SharingService.sharing` for why, and for what that deliberately does not disclose.
     */
    containerSharing: operation({
        responses: { 200: containerSharingSchema, 403: apiErrorSchema, 404: apiErrorSchema },
        params: containerParams,
        run: async (app, actor, { params }) => {
            const userId = personOf(actor);
            await app.aclService.require(userId, params.id, "view");
            return ok(await app.sharing.sharing(userId, params.id));
        }
    }),

    containerSecretsStatus: operation({
        responses: { 200: secretStatusSchema, 403: apiErrorSchema, 404: apiErrorSchema },
        params: containerParams,
        run: async (app, actor, { params }) => {
            await app.aclService.require(personOf(actor), params.id, "edit");
            return ok({ names: await app.secrets.names(params.id) });
        }
    }),

    // --- writes ---------------------------------------------------------------------------------------

    containerCreate: operation({
        responses: { 201: containerSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema },
        body: createContainerRequestSchema,
        services: true,
        run: async (app, actor, { body }) => ({ status: 201, body: await app.containerService.create(actor, body) })
    }),

    containerUpdate: operation({
        responses: { 200: containerSchema, 403: apiErrorSchema, 404: apiErrorSchema },
        params: containerParams,
        body: updateContainerRequestSchema,
        services: true,
        run: async (app, actor, { params, body }) => ok(await app.containerService.update(actor, params.id, body))
    }),

    containerMoveCreate: operation({
        responses: { 200: containerSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema },
        params: containerParams,
        body: moveContainerRequestSchema,
        services: true,
        run: async (app, actor, { params, body }) => ok(await app.containerService.move(actor, params.id, body))
    }),

    containerCopyCreate: operation({
        responses: { 201: containerSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema },
        params: containerParams,
        body: copyContainerRequestSchema,
        services: true,
        run: async (app, actor, { params, body }) => ({
            status: 201,
            body: await app.containerService.copy(actor, params.id, body)
        })
    }),

    containerDelete: operation({
        responses: { 204: z.null(), 403: apiErrorSchema, 404: apiErrorSchema },
        params: containerParams,
        services: true,
        run: async (app, actor, { params }) => {
            await app.containerService.remove(actor, params.id);
            return { status: 204 };
        }
    }),

    containerRestoreCreate: operation({
        responses: { 200: containerSchema, 403: apiErrorSchema, 404: apiErrorSchema },
        params: containerParams,
        services: true,
        run: async (app, actor, { params }) => ok(await app.containerService.restore(actor, params.id))
    }),

    /**
     * Deletes one trash entry for good.
     *
     * **A route of its own rather than `DELETE /api/containers/:id?permanent=true`**, and the reason
     * is the desktop rather than REST taste. The offline map is a `Record<RouteName, OfflineAnswer>`,
     * so the answer to "what does this app do with no server" is per **route name**: `containerDelete`
     * is `outbox`, written into the local copy and sent when there is a server again. A flag on that
     * route would inherit it, and a permanent delete that replays off a queue is unrecoverable — the
     * idempotency ledger that would stop it being applied twice is in the same database a restore
     * rewinds (ADR 0122). This one is `server`, and cannot be pressed on a plane.
     *
     * `user` only: a plugin service has no business emptying somebody's trash, and the agent is not
     * given an operation for it at all.
     */
    containerPurgeCreate: operation({
        responses: { 200: purgeResultSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema },
        params: containerParams,
        run: async (app, actor, { params }) => ok(await app.trash.purge(personOf(actor), params.id))
    }),

    /**
     * Empties it. Everything this account deleted, gone, now.
     *
     * `POST` rather than `DELETE /api/containers/trash`: it is not the deletion of a resource called
     * "trash", it is an operation over a set — and giving it a verb of its own is what stops it from
     * ever being reached by a client that meant to delete one container and got the URL wrong.
     */
    containerTrashEmpty: operation({
        responses: { 200: purgeResultSchema },
        run: async (app, actor) => ok(await app.trash.empty(personOf(actor)))
    }),

    /**
     * Changes who a container is shared with — **the owner, and nobody else** (ADR 0112).
     *
     * It used to ask for `admin`, which a grantee can hold, so a share could be passed on by whoever
     * received it and the person who made it would never know. `SharingService.share` is where that
     * rule now lives, together with the check that a level is one a share may actually carry.
     */
    containerAclSet: operation({
        responses: { 204: z.null(), 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema },
        params: containerParams,
        body: setAclRequestSchema,
        run: async (app, actor, { params, body }) => {
            await app.sharing.share(personOf(actor), params.id, body.grants);
            const row = await app.containerService.row(params.id);
            // Anyone subscribed has to re-evaluate: a revoked grant must close their subscription.
            app.containerService.emit({ containerId: row.id, parentId: row.parentId, change: "aclChanged" });
            return { status: 204 };
        }
    }),

    /**
     * Giving up a share. The recipient's own door, and the only write in this file that does not need
     * ownership: it can narrow what the caller reaches and nothing else.
     */
    containerAclLeave: operation({
        responses: { 200: z.object({ stillShared: z.boolean() }), 403: apiErrorSchema, 404: apiErrorSchema },
        params: containerParams,
        run: async (app, actor, { params }) => {
            const userId = personOf(actor);
            await app.aclService.require(userId, params.id, "view");
            const result = await app.sharing.leave(userId, params.id);
            const row = await app.containerService.row(params.id);
            app.containerService.emit({ containerId: row.id, parentId: row.parentId, change: "aclChanged" });
            return ok(result);
        }
    }),

    /**
     * 202, not 201: the response describes work that has been accepted and not yet done. The client
     * polls `GET /api/exports/:id`; a workflow awaits it.
     */
    containerExportCreate: operation({
        responses: { 202: exportJobSchema, 403: apiErrorSchema, 404: apiErrorSchema },
        params: containerParams,
        body: createExportRequestSchema,
        run: async (app, actor, { params, body }) => ({
            status: 202,
            body: await app.exportService.create(personOf(actor), params.id, body.mimeType)
        })
    }),

    /**
     * What the **upstream** behind this container has, past what has been mirrored (ADR 0062).
     *
     * A different question from `/api/search`, deliberately. That one asks the platform's index — this
     * instance, ranked, ACL-checked, instant — and for a mirror the index is a bounded subset by
     * design (§7.7). This asks somebody else's server, through the plugin that holds its credentials,
     * and answers with descriptions rather than containers: a hit here may never have been mirrored,
     * so it has no id in this instance until {@link mirror} is asked for one.
     *
     * A `POST` for a read, which is the one thing here worth explaining: the query is a person's
     * search terms, and putting them in a URL puts them in every access log between here and the
     * plugin's service. The mirrors' own search endpoints take a body for the same reason.
     */
    containerSearchCreate: operation({
        responses: {
            200: containerSearchResponseSchema,
            400: apiErrorSchema,
            403: apiErrorSchema,
            404: apiErrorSchema
        },
        params: containerParams,
        body: containerSearchQuerySchema,
        run: async (app, actor, { params, body }) =>
            ok(await app.upstreamSearch.search(personOf(actor), params.id, { q: body.q, limit: body.limit }))
    }),

    /**
     * Mirror-on-demand: make one upstream thing a real container, and say what to open (ADR 0062).
     *
     * **`edit`, checked in the service, not `view`.** Searching reads; this writes into somebody's
     * mailbox subtree, and a person who may read a mailbox but not change it may not cause a mail to
     * be filed in it. That asymmetry is the whole reason searching and mirroring are two calls rather
     * than one that quietly does both.
     */
    containerMirrorCreate: operation({
        responses: {
            200: containerMirrorResponseSchema,
            400: apiErrorSchema,
            403: apiErrorSchema,
            404: apiErrorSchema
        },
        params: containerParams,
        body: containerMirrorRequestSchema,
        run: async (app, actor, { params, body }) =>
            ok(
                await app.upstreamSearch.mirror(personOf(actor), params.id, {
                    locator: body.locator,
                    ...(body.upstreamId && { upstreamId: body.upstreamId })
                })
            )
    }),

    /**
     * A plugin's frontend asking its own service to do something: send this mail, refresh this folder.
     *
     * Two things happen here and neither belongs to the plugin. The **permission check** — may this
     * user do this to that container — goes through the same guard as every other one; and the
     * **forwarding**, because the browser is held to `connect-src 'self'` (D4) and could not reach the
     * service's origin even if it were trusted to.
     *
     * The plugin id in the path is not taken on faith: the container's own type must belong to that
     * plugin, so a frontend cannot use one plugin's service to act on another's containers.
     */
    pluginRpcCreate: operation({
        responses: { 200: pluginRpcResponseSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema },
        params: pluginParams,
        body: pluginRpcRequestSchema,
        run: async (app, actor, { params, body, idempotencyKey }) => {
            const userId = personOf(actor);
            let idempotency = idempotencyStores.get(app);
            if (!idempotency) {
                idempotency = new IdempotencyStore(app.db, app.log);
                idempotencyStores.set(app, idempotency);
            }
            // A key means "I may have asked this before". Answered from the memo when so, before any
            // permission walk and long before the plugin's service hears about it — the point is that
            // nothing happens a second time, and the cheapest way to guarantee that is to do nothing.
            if (idempotencyKey) {
                const remembered = await idempotency.recall(userId, idempotencyKey, rpcRoute);
                if (remembered !== undefined) {
                    return ok(remembered);
                }
            }
            // The plugin id in the path is not taken on faith: the container's own type must belong to
            // that plugin, so a frontend cannot use one plugin's service to act on another's containers.
            const row = await app.containerService.row(body.containerId);
            const descriptor = await app.containerTypes.describeType(row.type);
            if (descriptor.pluginId !== params.id) {
                throw forbidden("That container does not belong to that plugin");
            }
            // What the action needs is the **manifest's** answer, not the caller's. The request may ask
            // for a stricter check than the manifest declares and may not ask for a looser one; an
            // action the manifest does not declare gets `edit`, so a plugin that adds one without saying
            // what it costs does not get the cheapest answer.
            const declared = descriptor.actions.find((action) => action.id === body.action)?.permission;
            const required = declared ?? "edit";
            const asked = body.permission;
            const level = asked && permissionAtLeast(asked, required) ? asked : required;
            await app.aclService.require(userId, body.containerId, level);
            const result = await app.pluginRegistry.callBackend(params.id, {
                ...body,
                userId,
                containerType: row.type
            });
            const answer = { result };
            if (idempotencyKey) {
                await idempotency.record(userId, idempotencyKey, rpcRoute, answer);
            }
            return ok(answer);
        }
    })
};

/**
 * The HTTP half: the routes for these operations, registered from the table, for the callers HTTP is
 * still for — plugin services, scripts, the tests, and the desktop app's own origin while it has no
 * upstream socket (ADR 0138).
 *
 * Method, path and guard come from the route catalogue (`@note/protocol`'s `routes`), and the schemas
 * and the handler from the entry, so a route here cannot accept what the socket refuses or answer what
 * it would not. `packages/server/test/routes.test.ts` still checks the registrations against the
 * catalogue, guard for guard.
 */
export async function registerOperationRoutes(app: FastifyInstance): Promise<void> {
    for (const op of Object.keys(operations) as SocketOp[]) {
        const entry = operations[op];
        const route = routes[op];
        const guard: preHandlerHookHandler =
            route.actor === "userOrService" ? app.requireUserOrService : app.requireUser;
        app.route({
            method: route.method,
            url: route.pattern,
            preHandler: guard,
            schema: {
                tags: [op.startsWith("plugin") ? "plugins" : "containers"],
                ...(entry.params && { params: entry.params }),
                ...(entry.query && { querystring: entry.query }),
                ...(entry.body && { body: entry.body }),
                response: entry.responses
            },
            handler: async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
                const actor: Actor =
                    entry.services && request.service ? { service: request.service } : request.principal!.userId;
                const answer = await entry.run(app, actor, {
                    params: request.params,
                    query: request.query,
                    body: request.body,
                    idempotencyKey: IdempotencyStore.keyOf(request.headers as Record<string, unknown>)
                });
                return reply.status(answer.status).send(answer.body ?? null);
            }
        });
    }
}
