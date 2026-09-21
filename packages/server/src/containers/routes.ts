import {
    apiErrorSchema,
    childrenQuerySchema,
    containerAclSchema,
    containerActionSchema,
    containerCrdtQuerySchema,
    containerIdsQuerySchema,
    childrenBatchQuerySchema,
    crdtBatchQuerySchema,
    readContainerTextsResponseSchema,
    readChildrenBatchResponseSchema,
    readCrdtBatchResponseSchema,
    CRDT_BATCH_BYTES,
    type ContainerText,
    type ContainerPage,
    type ContainerCrdt,
    containerCrdtSchema,
    containerMirrorRequestSchema,
    containerMirrorResponseSchema,
    containerPageSchema,
    containerSchema,
    containerSearchQuerySchema,
    containerSearchResponseSchema,
    containerSharingSchema,
    containerTextQuerySchema,
    containerTextSchema,
    containersQuerySchema,
    contentsQuerySchema,
    CONTENTS_LIMIT,
    collectRequestSchema,
    collectResultSchema,
    copyContainerRequestSchema,
    createContainerRequestSchema,
    discardChildrenRequestSchema,
    discardResultSchema,
    embedCheckQuerySchema,
    embedCheckSchema,
    idSchema,
    moveContainerRequestSchema,
    readContainersResponseSchema,
    readContentResponseSchema,
    readContentsResponseSchema,
    secretStatusSchema,
    secretValuesSchema,
    setAclRequestSchema,
    shareOverviewSchema,
    setSecretsRequestSchema,
    changesQuerySchema,
    firstCopyQuerySchema,
    firstCopySchema,
    changesSchema,
    purgeResultSchema,
    trashPageSchema,
    trashQuerySchema,
    updateContainerRequestSchema,
    writeContainerCrdtRequestSchema,
    writeContainerCrdtResponseSchema,
    writeContentRequestSchema,
    writeContentResponseSchema
} from "@note/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Actor, ServicePrincipal } from "../auth/principal.js";
import { badRequest, notFound } from "../http/errors.js";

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
    const sharing = app.sharing;
    const trash = app.trash;

    routes.get(
        "/api/containers/roots",
        {
            preHandler: app.requireUser,
            schema: { tags: ["containers"], response: { 200: z.array(containerSchema) } }
        },
        async (request) => containers.roots(request.principal!.userId)
    );

    /**
     * What this account has shared and what has been shared with it (ADR 0116).
     *
     * Beside the roots deliberately: together they are everything the sidebar draws that it cannot
     * reach by descending from somewhere. A shared *root* is in `roots` because it is one; a shared
     * folder six levels inside somebody else's tree is here, because nothing else would ever list it.
     */
    routes.get(
        "/api/containers/shares",
        {
            preHandler: app.requireUser,
            schema: { tags: ["containers"], response: { 200: shareOverviewSchema } }
        },
        async (request) => sharing.overview(request.principal!.userId)
    );

    /**
     * What has changed since a watermark (ADR 0124).
     *
     * Beside `roots`, `shares` and `trash` because it is a static path under `/api/containers/` and
     * has to be declared where fastify will not read `changes` as an `:id`.
     *
     * **It is the answer to a question the desktop copy could not ask.** Its walk re-fetched every
     * container's document on every pass — 80,000 requests on the development instance to find the
     * 563 containers that have a document at all — because nothing let it say what it already held.
     * One number now does: `container.rev` and `crdt_update.seq` draw from the same sequence, so a
     * reader remembers one watermark and asks one question.
     *
     * A reader with no watermark is not served by this and should ask `/api/containers/all` instead:
     * a feed reports what changed, and "everything there is" is a different question — asked of the
     * ACL rather than of the clock. See the route below.
     */
    routes.get(
        "/api/containers/changes",
        {
            preHandler: app.requireUser,
            schema: { tags: ["containers"], querystring: changesQuerySchema, response: { 200: changesSchema } }
        },
        async (request) => app.changes.since(request.principal!.userId, request.query.since, request.query.limit)
    );

    /**
     * Everything this account can read, for a copy that is starting from nothing (ADR 0136).
     *
     * The other half of the feed above, and the reason `since=0` is documented as not being a first
     * copy: that scan is over the instance's clock, so a reader holding nothing pages through
     * everybody else's churn to reach its own — about 1,250 pages on the development instance. This
     * one is scoped by the ACL before it is paged, so the cost is a fact about the reader.
     *
     * Static path, before `:id`, for the reason `/roots` establishes. `all` rather than `sync`
     * because it says what it answers: this is not a protocol, it is a listing with no parent.
     */
    routes.get(
        "/api/containers/all",
        {
            preHandler: app.requireUser,
            schema: { tags: ["containers"], querystring: firstCopyQuerySchema, response: { 200: firstCopySchema } }
        },
        async (request) => app.changes.firstCopy(request.principal!.userId, request.query.after, request.query.limit)
    );

    /**
     * The trash: what this account deleted, newest first (ADR 0123).
     *
     * Registered beside `roots` and `shares` because it is the third listing that cannot be reached by
     * descending from anywhere — and, more prosaically, because a static path under
     * `/api/containers/` has to be declared where fastify will not read `trash` as an `:id`.
     *
     * **One entry per delete.** A folder of five hundred things is one row here, with the count beside
     * it, because a list of five hundred rows is not something anybody restores from.
     */
    routes.get(
        "/api/containers/trash",
        {
            preHandler: app.requireUser,
            schema: { tags: ["containers"], querystring: trashQuerySchema, response: { 200: trashPageSchema } }
        },
        async (request) =>
            trash.list(request.principal!.userId, { after: request.query.after, limit: request.query.limit })
    );

    /**
     * Empties it. Everything this account deleted, gone, now.
     *
     * `POST` rather than `DELETE /api/containers/trash`: it is not the deletion of a resource called
     * "trash", it is an operation over a set — and giving it a verb of its own is what stops it from
     * ever being reached by a client that meant to delete one container and got the URL wrong.
     */
    routes.post(
        "/api/containers/trash/empty",
        {
            preHandler: app.requireUser,
            schema: { tags: ["containers"], response: { 200: purgeResultSchema } }
        },
        async (request) => trash.empty(request.principal!.userId)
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
                includeDeleted: request.query.includeDeleted,
                query: request.query.query,
                sort: request.query.sort,
                dir: request.query.dir
            })
    );

    /**
     * The §5 text projection of a container — **the one door** (ADR 0036). What the agent reads, what
     * search tokenises, what an export flattens. `view` is enough: it is the same content the
     * container itself discloses, in a plainer shape.
     *
     * Answered by the platform for the four layouts the platform owns and by the type's own plugin
     * service for everything else, which is what makes a calendar event, a table and a mirrored mail
     * readable at all. A type whose plugin publishes no projection answers with its title and says so
     * in `source`, because an empty string reads as an empty container.
     *
     * A **service** calling this is usually composing: it was asked for a container's text, that text
     * embeds another container, and no plugin may import another (§2.5). Its `ticket` says which walk
     * the read belongs to, and the platform — not the service — decides what is left of that walk's
     * depth and character budget.
     */
    routes.get(
        "/api/containers/:id/text",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                querystring: containerTextQuerySchema,
                response: { 200: containerTextSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => {
            const service = request.service;
            if (service && request.query.ticket) {
                return app.textProjection.projectForService(service.pluginId, request.params.id, request.query.ticket);
            }
            if (service) {
                // A service reading a container outside any projection: its own containers only, by
                // the same rule as every other service call (ADR 0010).
                await acl.requireService(service, request.params.id);
                return app.textProjection.projectForOwnService(request.params.id);
            }
            return app.textProjection.project(request.principal!.userId, request.params.id);
        }
    );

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
    routes.post(
        "/api/containers/:id/search",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                body: containerSearchQuerySchema,
                response: {
                    200: containerSearchResponseSchema,
                    400: apiErrorSchema,
                    403: apiErrorSchema,
                    404: apiErrorSchema
                }
            }
        },
        async (request) => {
            const { q, limit } = containerSearchQuerySchema.parse(request.body);
            return app.upstreamSearch.search(request.principal!.userId, request.params.id, { q, limit });
        }
    );

    /**
     * Mirror-on-demand: make one upstream thing a real container, and say what to open (ADR 0062).
     *
     * **`edit`, checked in the service, not `view`.** Searching reads; this writes into somebody's
     * mailbox subtree, and a person who may read a mailbox but not change it may not cause a mail to
     * be filed in it. That asymmetry is the whole reason searching and mirroring are two calls rather
     * than one that quietly does both.
     */
    routes.post(
        "/api/containers/:id/mirror",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                body: containerMirrorRequestSchema,
                response: {
                    200: containerMirrorResponseSchema,
                    400: apiErrorSchema,
                    403: apiErrorSchema,
                    404: apiErrorSchema
                }
            }
        },
        async (request) => {
            const body = containerMirrorRequestSchema.parse(request.body);
            return app.upstreamSearch.mirror(request.principal!.userId, request.params.id, {
                locator: body.locator,
                ...(body.upstreamId && { upstreamId: body.upstreamId })
            });
        }
    );

    /**
     * A container's CRDT snapshot — for the service whose plugin owns its type (ADR 0036), and for a
     * client copying the instance to read offline (ADR 0041).
     *
     * A service could write a container's content since ADR 0010 and could not read it back, which is
     * why `toText` was impossible for every type with a layout of its own — a table's service cannot
     * turn cells into a sentence without the cells.
     *
     * It was `requirePluginService` and nothing else, on the reasoning that a browser has the document
     * over the sync socket and no business with somebody else's bytes. The first half of that is true
     * and the second half proved too wide: **the desktop app's "Everything" walk has no socket-shaped
     * way to ask.** ADR 0041 decided the local copy is a walk that asks for the URLs a client would,
     * and the one thing it could not fetch was the documents — so a container copied for reading
     * offline arrived as a row, a listing, a text projection and no content at all. Somebody who chose
     * "Everything", waited for it to finish and opened a page they had not opened before got an empty
     * document, which is the failure ADR 0041 exists to prevent.
     *
     * Subscribing per container to get them over the socket was the alternative and is the wrong
     * shape: the walk wants each document **once**, and a subscription is a standing relationship this
     * process and the server would then both have to hold for every container on the instance.
     *
     * So `requireUserOrService`, and `requireActor` decides what each may read. This gives a user
     * nothing they did not already have: `ws/sync.ts` hands the same bytes to anyone `acl.resolve`
     * answers for, so `view` here is the same door with the same guard on it. Writing is unchanged and
     * stays a service's alone — see the `PUT` below.
     */
    routes.get(
        "/api/containers/:id/crdt",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                querystring: containerCrdtQuerySchema,
                response: { 200: containerCrdtSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => {
            // `view`, which for a service `requireActor` reads as the type rule and nothing weaker.
            await acl.requireActor(actorOf(request), request.params.id, "view");
            const row = await containers.row(request.params.id);
            const descriptor = await app.containerTypes.describeType(row.type);
            const snapshot = await app.crdtService.exportFrom(request.params.id, request.query.kind, undefined);
            return {
                snapshot: Buffer.from(snapshot).toString("base64"),
                schema: descriptor.crdtSchema ?? null
            };
        }
    );

    /**
     * The same document, written — the other half of the read above, and new since 2026-08-24.
     *
     * ADR 0010 gave a service a way to write **markdown** (`PUT /content`), and ADR 0036 gave it a way
     * to *read* any layout. Between them was a gap the shape of every type that is not markdown: a
     * `table@1` could be read by anything and written by a browser only, so `table.fromCells` lived in
     * a page and the assistant — which has no page — could make an empty grid of the right size and
     * nothing else. That is the same "a door with nothing behind it" ADR 0057 removed for workflows.
     *
     * **Its own types, strictly.** `requireService` would also allow a child two manifests agreed on
     * (a `file` inside a `mail-message`), and that is right for reading a container the service
     * maintains. It is not right for handing over raw CRDT bytes: what the layout of somebody else's
     * type means is their business, and a service that may write those bytes may write anything into
     * it. So this checks `containerTypes` itself and the wider rule stays where it was.
     *
     * **Content only.** The tree document is where a container's *place* is decided, and a place is
     * an ACL question (ADR 0112): a service that could write one could move every inheriting child
     * of its container anywhere it liked. No plugin has ever needed to, and the request schema no
     * longer offers it — a service that wants a container elsewhere asks `POST /move`, which is
     * guarded like every other structural change.
     *
     * The update is applied as a peer's changes and published to whoever has the container open, so a
     * table the assistant filled appears in front of a person looking at it rather than on reload.
     */
    routes.put(
        "/api/containers/:id/crdt",
        {
            preHandler: app.requirePluginService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                body: writeContainerCrdtRequestSchema,
                response: {
                    200: writeContainerCrdtResponseSchema,
                    400: apiErrorSchema,
                    403: apiErrorSchema,
                    404: apiErrorSchema
                }
            }
        },
        async (request) => {
            const service = request.service!;
            const row = await containers.row(request.params.id);
            if (!service.containerTypes.includes(row.type)) {
                // Not found rather than forbidden, exactly as `resolveService` answers: a service must
                // not be able to learn which container ids exist outside its own types.
                throw notFound("No such container");
            }
            const update = Buffer.from(request.body.update, "base64");
            if (update.length === 0) {
                throw badRequest("The update was empty or not base64");
            }
            const applied = await app.crdtService.applyUpdate(
                request.params.id,
                request.body.kind,
                update,
                `plugin:${service.pluginId}`
            );
            app.syncHub.publishServerUpdate(request.params.id, request.body.kind, applied.payload);
            return { applied: applied.payload.length };
        }
    );

    /**
     * Whether `:id` may embed `?target` without closing a loop of embeds — asked *before* the embed is
     * written, by whatever is about to write it (a drop, a slash command, the agent). See
     * `DocumentProjection.canEmbed` for why this cannot be answered by the client alone: the embed
     * graph is a DAG spanning containers it may not have loaded, and half of it may not be readable
     * by this user at all.
     */
    routes.get(
        "/api/containers/:id/can-embed",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                querystring: embedCheckQuerySchema,
                response: { 200: embedCheckSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => ({
            allowed: await app.documentProjection.canEmbed(actorOf(request), request.params.id, request.query.target)
        })
    );

    /**
     * "This page's text no longer holds `:id`" — see `DocumentProjection.collect` (ADR 0201).
     *
     * A report of an edit rather than a request to delete, which is why the ordinary answer to
     * everything the rule does not cover is `{ collected: false }` and not a refusal.
     */
    routes.post(
        "/api/containers/:id/collect",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                body: collectRequestSchema,
                response: { 200: collectResultSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => ({
            collected: await app.documentProjection.collect(actorOf(request), request.params.id, request.body.from)
        })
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

    /**
     * Drops what a mirror put under a container, so it can put it there again (ADR 0178).
     *
     * **Its own route, for the reason the purge below has its own route.** The offline map answers per
     * route name, `containerDelete` is `outbox`, and a destroy that replays off a queue is
     * unrecoverable — so this cannot be a flag on it. It is `server`, and a mirror re-importing is
     * something that happens with a server in any case.
     *
     * `service` only, and only for the types the calling plugin declared. A person wanting a room's
     * history gone deletes the room.
     */
    routes.post(
        "/api/containers/:id/discard",
        {
            preHandler: app.requirePluginService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                body: discardChildrenRequestSchema,
                response: { 200: discardResultSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => {
            const discarded = await containers.discardChildren(
                { service: request.service! },
                request.params.id,
                request.body.types
            );
            return { discarded };
        }
    );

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
    routes.post(
        "/api/containers/:id/purge",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                response: { 200: purgeResultSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => trash.purge(request.principal!.userId, request.params.id)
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

    /**
     * Every container of one of the calling service's own types.
     *
     * A stateless service has to reconcile after a restart — which mail accounts exist, which folders
     * were already mirrored — and until now it could only learn that from events, which is to say
     * only about things that changed while it happened to be connected. Scoped to the service's
     * declared types by the same rule that governs everything else it may touch, so this discloses
     * nothing it could not already reach one id at a time.
     *
     * Users are refused rather than served a filtered version: a person browsing by type is what
     * search is for, and it applies the ACL.
     */
    routes.get(
        "/api/containers/by-type",
        {
            preHandler: app.requirePluginService,
            schema: {
                tags: ["containers"],
                querystring: z.object({
                    type: z.string().min(1).max(120),
                    after: idSchema.optional(),
                    limit: z.coerce.number().int().min(1).max(500).default(200)
                }),
                response: { 200: containerPageSchema, 403: apiErrorSchema }
            }
        },
        async (request) =>
            containers.listByType({ service: request.service! }, request.query.type, {
                after: request.query.after,
                limit: request.query.limit
            })
    );

    // --- content, written by the server (ADR 0010) --------------------------------------------------

    /**
     * Replaces or appends to a container's markdown.
     *
     * The caller that needs this is a plugin service: it holds no CRDT document, the gateway refuses
     * binary frames from it on purpose, and it has just created a container for a mail it mirrored
     * with nothing in it. A user with `edit` may call it too — "set this document's text" is an
     * ordinary request and two implementations of it would be one too many.
     */
    routes.put(
        "/api/containers/:id/content",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                body: writeContentRequestSchema,
                response: {
                    200: writeContentResponseSchema,
                    400: apiErrorSchema,
                    403: apiErrorSchema,
                    404: apiErrorSchema
                }
            }
        },
        async (request) => {
            const row = await containers.row(request.params.id);
            const written = await app.contentWriter.write(
                actorOf(request),
                request.params.id,
                row.type,
                request.body.text,
                request.body.mode
            );
            return { written };
        }
    );

    /**
     * The markdown back out again, for a reader that will not edit it.
     *
     * The alternative is the CRDT socket, and for a mirrored transcript that is the wrong instrument:
     * a chat room with fifty messages would open fifty live documents to read text that only ever
     * changes when somebody else's server says it did. `/text` is not the same thing — that is the §5
     * plain-text projection, with the marks stripped out.
     */
    routes.get(
        "/api/containers/:id/content",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                response: { 200: readContentResponseSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => {
            const row = await containers.row(request.params.id);
            return { text: await app.contentWriter.read(actorOf(request), request.params.id, row.type) };
        }
    );

    /**
     * A page of **containers** by id, for a caller that has a list of ids and needs the rows.
     *
     * The counterpart of the batched body read below, and the same argument (ADR 0059): a search
     * panel draws twenty rows, and a plugin drawing its own — a chat message as a face and a time —
     * needs each hit's container. Twenty `get`s is twenty round trips to put one list up.
     *
     * Static path, before `:id`, for the reason `/roots` establishes. A container this caller may not
     * read is **left out** rather than reported, which is the rule `children` follows: the answer must
     * not disclose that an id exists.
     */
    routes.get(
        "/api/containers/batch",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                querystring: containersQuerySchema,
                response: { 200: readContainersResponseSchema, 400: apiErrorSchema }
            }
        },
        async (request) => {
            const ids = askedFor(request.query.ids);
            const items = await Promise.all(
                ids.map(async (id) => containers.get(actorOf(request), id).catch(() => undefined))
            );
            return { items: items.filter((item) => item !== undefined) };
        }
    );

    /*
     * ---------------------------------------------------------------------------------------------
     * The batched reads a copy is made of (ADR 0133).
     *
     * The three below and `containerBlobsBatch` next door exist for the desktop walk, and the
     * arithmetic is the argument: four requests per container over 58,595 of them is ~235,000
     * requests for one pass of "Everything", which at the default read budget is nine minutes of
     * sustained four-hundred-a-second against an instance somebody else is using. By a hundred it is
     * a little over two thousand.
     *
     * **They save round trips, not work.** Each does the same per-container work and the same
     * per-container permission check inside its loop; what goes away is the request, the
     * authentication, the rate-limit token and the round trip around each one. Over a tunnel or a
     * VPN — how a desktop app usually reaches its instance — that is nearly all of the elapsed time.
     *
     * Static paths before `:id`, for the reason `/roots` establishes. A container the caller may not
     * read is **left out** rather than reported, which is the rule `children` follows and for the same
     * reason: the answer must not disclose that an id exists.
     * ---------------------------------------------------------------------------------------------
     */

    /**
     * The §5 text projection for many containers at once.
     *
     * The one whose per-item cost is not the platform's: a type the platform does not own answers this
     * from its plugin's service (ADR 0036). Batching the wire does not batch those — there are still a
     * hundred service calls — but they stop each carrying a round trip from the machine copying.
     *
     * **The work is batched too, since 2026-09-10.** This was a `for` loop calling `project` once per
     * container, and the loop was deliberate: a hundred concurrent plugin-service calls out of one
     * request is a burst this route would be inflicting on a service that has no say in it. What that
     * reasoning missed is that the plugins were never the cost. Every container, whoever owns it, paid
     * an ACL walk, a row read and a CRDT log position — three round trips, in series, before a
     * character was produced, and a warm cache saved none of them because its key is made of two.
     * Measured: 2.91 queries and 3.3ms per container, `document` and `rocketchat-message` alike, and
     * 40% of the wall clock of a desktop first copy. `projectMany` does those three once for the
     * batch and derives eight at a time, which is a bound a service can live with and a hundred was
     * not.
     */
    routes.get(
        "/api/containers/texts",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                querystring: containerIdsQuerySchema,
                response: { 200: readContainerTextsResponseSchema, 400: apiErrorSchema }
            }
        },
        async (request) => {
            const asked = askedFor(request.query.ids);
            const found = request.service
                ? await projectOwn(request.service, asked)
                : await app.textProjection.projectMany(request.principal!.userId, asked);
            // In the order asked, and short where a container was refused or could not be projected —
            // the same answer the per-container `catch` this replaced produced.
            const items: (ContainerText & { id: string })[] = [];
            for (const id of asked) {
                const text = found.get(id);
                if (text) {
                    items.push({ id, ...text });
                }
            }
            return { items };
        }
    );

    /**
     * The batch for a **service**: its own containers only, one guard per id, the rule the single
     * route applies (ADR 0010). Refused ids are left out rather than failing the batch, which is what
     * the user form does with an id the user may not read.
     *
     * This route read `principal!.userId` for every caller, and a service has no principal — so a
     * service asking the batch got a 500, where the single route it batches answers it. Nothing ran,
     * so nothing was exposed; it was a door the catalogue said was open and was not.
     */
    async function projectOwn(
        service: ServicePrincipal,
        asked: readonly string[]
    ): Promise<Map<string, ContainerText>> {
        const found = new Map<string, ContainerText>();
        for (const id of asked) {
            const text = await acl
                .requireService(service, id)
                .then(() => app.textProjection.projectForOwnService(id))
                .catch(() => undefined);
            if (text) {
                found.set(id, text);
            }
        }
        return found;
    }

    /**
     * A page of children for many parents at once.
     *
     * `limit` is per parent, and each parent gets its own `nextCursor`: a parent with more children
     * than fit is paged individually by the caller afterwards. A cursor shared across parents would
     * make the answer's size depend on which parents were listed together, which is the property this
     * route exists to remove.
     */
    routes.get(
        "/api/containers/children",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                querystring: childrenBatchQuerySchema,
                response: { 200: readChildrenBatchResponseSchema, 400: apiErrorSchema }
            }
        },
        async (request) => {
            const actor = actorOf(request);
            const parents = askedFor(request.query.parents);
            const items: (ContainerPage & { id: string })[] = [];
            // In batches, as the batched body read does and for the same reason: a hundred keyset
            // queries starting together would hold the database pool for the length of the read.
            for (let index = 0; index < parents.length; index += 16) {
                const found = await Promise.all(
                    parents.slice(index, index + 16).map(async (id) => {
                        const page = await containers
                            .children(actor, id, {
                                limit: request.query.limit,
                                includeDeleted: false
                            })
                            .catch(() => undefined);
                        return page ? { id, ...page } : undefined;
                    })
                );
                items.push(...found.filter((entry) => entry !== undefined));
            }
            return { items };
        }
    );

    /**
     * Snapshots for many containers at once, **as many as fit in {@link CRDT_BATCH_BYTES}**.
     *
     * The one batched read that can be large: a snapshot is the bulk of what a copy weighs, and a
     * hundred of them in one body is how a batch route becomes the enormous response it was meant to
     * prevent. So this answers what fits and names the rest in `remaining` — most batches are a
     * hundred empty or tiny documents in a few kilobytes, and a folder of long documents degrades
     * towards one-per-request instead of producing a body nothing can hold.
     *
     * `remaining` is **not** a refusal, and a caller that ignores it copies part of a workspace while
     * believing it copied all of it.
     */
    routes.get(
        "/api/containers/crdt",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                querystring: crdtBatchQuerySchema,
                response: { 200: readCrdtBatchResponseSchema, 400: apiErrorSchema }
            }
        },
        async (request) => {
            const actor = actorOf(request);
            const asked = askedFor(request.query.ids);
            /*
             * **The guard and the rows once, for the batch.**
             *
             * This was inside the loop below — an ACL walk to the root and a row read per container,
             * in series, before the export that is the actual work. Measured on the development
             * instance: 2.47 queries and 2.4ms per container, of which the export is a fraction. The
             * same fault `GET /api/containers/texts` had, and the same fix: a route that batches its
             * wire and not its lookups has not batched anything.
             *
             * The **export** stays one at a time, because the budget below decides how far down the
             * list to go and a concurrent read cannot be un-spent.
             */
            const levels = await acl.resolveActorMany(actor, asked);
            const rows = await containers.rows(asked.filter((id) => levels.has(id)));
            const types = await app.containerTypes.knownTypes();
            const schemas = new Map(types.map((descriptor) => [descriptor.type, descriptor.crdtSchema ?? null]));

            const items: (ContainerCrdt & { id: string })[] = [];
            let spent = 0;
            for (let at = 0; at < asked.length; at += 1) {
                const id = asked[at]!;
                /*
                 * The budget is checked **before** each read after the first, so one enormous document
                 * is always answered rather than being the id that can never be asked for on its own.
                 * A caller that gets `{ items: [], remaining: [it] }` for a single id would loop.
                 */
                if (items.length > 0 && spent >= CRDT_BATCH_BYTES) {
                    return { items, remaining: asked.slice(at) };
                }
                const snapshot = await readSnapshot(id).catch(() => undefined);
                if (!snapshot) {
                    continue;
                }
                spent += snapshot.snapshot.length;
                items.push({ id, ...snapshot });
            }
            return { items, remaining: [] };

            async function readSnapshot(id: string): Promise<ContainerCrdt | undefined> {
                const row = rows.get(id);
                // Absent means refused above, gone, or of a type this instance does not know — the
                // three the per-container reads answered by throwing, and the loop by skipping.
                if (!row || !schemas.has(row.type)) {
                    return undefined;
                }
                const bytes = await app.crdtService.exportFrom(id, request.query.kind, undefined);
                return {
                    snapshot: Buffer.from(bytes).toString("base64"),
                    schema: schemas.get(row.type) ?? null
                };
            }
        }
    );

    /**
     * The same, for a page of them.
     *
     * Forty messages of a chat room used to be forty of the request above — forty round trips and
     * forty permission checks to draw one screen, which is the whole of what "opening a room is slow"
     * measured. The work per container is identical; what this removes is the forty of everything
     * around it. Bounded, and the bound is the protocol's, so a caller cannot ask for a room.
     *
     * Static path rather than a body: this is a read, and `/roots` above establishes that a fixed
     * segment beats `:id` in the router.
     */
    routes.get(
        "/api/containers/contents",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                querystring: contentsQuerySchema,
                response: { 200: readContentsResponseSchema, 400: apiErrorSchema }
            }
        },
        async (request) => {
            const ids = askedFor(request.query.ids);
            const items: { id: string; text: string }[] = [];
            // In batches rather than all at once: each of these opens a CRDT document, and a hundred
            // of them starting together would take the database pool for the length of the read.
            for (let index = 0; index < ids.length; index += 16) {
                const batch = await Promise.all(
                    ids.slice(index, index + 16).map(async (id) => {
                        const row = await containers.row(id).catch(() => undefined);
                        if (!row) {
                            return undefined;
                        }
                        // A container this caller cannot read is left out, not reported — the same
                        // rule `children` follows, and for the same reason.
                        const text = await app.contentWriter
                            .read(actorOf(request), id, row.type)
                            .catch(() => undefined);
                        return text === undefined ? undefined : { id, text };
                    })
                );
                items.push(...batch.filter((entry) => entry !== undefined));
            }
            return { items };
        }
    );

    // --- secrets (ADR 0010) -------------------------------------------------------------------------

    /**
     * The values, for the plugin service that owns them — and for nobody else, which is why this route
     * takes `requirePluginService` rather than `requireUserOrService`. There is deliberately no shape
     * of this request that a browser can make.
     */
    routes.get(
        "/api/containers/:id/secrets",
        {
            preHandler: app.requirePluginService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                response: { 200: secretValuesSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => {
            const service = request.service!;
            await acl.requireService(service, request.params.id);
            return { secrets: await app.secrets.values(request.params.id, service.pluginId) };
        }
    );

    /** What a user may know: which names are set. Never a value, not even the one they just typed. */
    routes.get(
        "/api/containers/:id/secrets/status",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                response: { 200: secretStatusSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => {
            await acl.require(request.principal!.userId, request.params.id, "edit");
            return { names: await app.secrets.names(request.params.id) };
        }
    );

    /**
     * Writing one directly, without going through the container's configuration. The account dialog
     * uses `PATCH /api/containers/:id` and never this; it exists for the case where a credential is
     * replaced on its own — a rotated token — and for a service storing something it obtained itself,
     * such as a refresh token it was handed at the end of an OAuth exchange.
     */
    routes.put(
        "/api/containers/:id/secrets",
        {
            preHandler: app.requireUserOrService,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                body: setSecretsRequestSchema,
                response: { 200: secretStatusSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => {
            await acl.requireActor(actorOf(request), request.params.id, "edit");
            // The owner's or the service's, never a grantee's (ADR 0117) — see
            // `ContainerService.assertMayConfigure` for what a grantee could otherwise do with it.
            await containers.requireMayConfigure(actorOf(request), request.params.id);
            const row = await containers.row(request.params.id);
            const descriptor = await app.containerTypes.describeType(row.type);
            await app.secrets.set(request.params.id, descriptor.pluginId, request.body.secrets);
            return { names: await app.secrets.names(request.params.id) };
        }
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
            const [own, inherited] = await Promise.all([
                acl.listGrants(request.params.id),
                acl.listInheritedGrants(request.params.id)
            ]);
            return {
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

    /**
     * Changes who a container is shared with — **the owner, and nobody else** (ADR 0116).
     *
     * It used to ask for `admin`, which a grantee can hold, so a share could be passed on by whoever
     * received it and the person who made it would never know. `SharingService.share` is where that
     * rule now lives, together with the check that a level is one a share may actually carry.
     */
    routes.put(
        "/api/containers/:id/acl",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                body: setAclRequestSchema,
                response: { 204: z.null(), 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request, reply) => {
            const userId = request.principal!.userId;
            await sharing.share(userId, request.params.id, request.body.grants);
            const row = await containers.row(request.params.id);
            // Anyone subscribed has to re-evaluate: a revoked grant must close their subscription.
            containers.emit({ containerId: row.id, parentId: row.parentId, change: "aclChanged" });
            return reply.status(204).send(null);
        }
    );

    /**
     * Who reaches this container, for the sharing dialog. Readable by anybody who can read it —
     * see `SharingService.sharing` for why, and for what that deliberately does not disclose.
     */
    routes.get(
        "/api/containers/:id/sharing",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                response: { 200: containerSharingSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => {
            const userId = request.principal!.userId;
            await acl.require(userId, request.params.id, "view");
            return sharing.sharing(userId, request.params.id);
        }
    );

    /**
     * Giving up a share. The recipient's own door, and the only write in this file that does not need
     * ownership: it can narrow what the caller reaches and nothing else.
     */
    routes.delete(
        "/api/containers/:id/acl/me",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["containers"],
                params: paramsSchema,
                response: {
                    200: z.object({ stillShared: z.boolean() }),
                    403: apiErrorSchema,
                    404: apiErrorSchema
                }
            }
        },
        async (request) => {
            const userId = request.principal!.userId;
            await acl.require(userId, request.params.id, "view");
            const result = await sharing.leave(userId, request.params.id);
            const row = await containers.row(request.params.id);
            containers.emit({ containerId: row.id, parentId: row.parentId, change: "aclChanged" });
            return result;
        }
    );

    // --- container types ------------------------------------------------------------------------------

    const typeSchema = z.object({
        type: z.string(),
        pluginId: z.string(),
        label: z.string(),
        icon: z.string(),
        /** A glyph the plugin ships, as lucide-grid path data. Null for the types that use a name. */
        iconPaths: z.array(z.string()).nullable(),
        requiresConfiguration: z.boolean(),
        /** The questions to ask before creating one, and which of the answers are credentials. */
        configSchema: z.record(z.string(), z.unknown()).nullable(),
        secrets: z.array(z.string()),
        structural: z.boolean(),
        // Something other than the user decides this container's name and place — a mirrored mail, a
        // wiki page, a section of a document. The sidebar offers no rename, appearance, cut or delete
        // over one; see the manifest's `derived`.
        derived: z.boolean(),
        // The config key that hides a row from the sidebar (ADR 0155). Null for nearly every type.
        hiddenBy: z.string().nullable(),
        openCapture: z.boolean(),
        // Sent so the client can answer "what may be put here" for every level of the tree from one
        // listing, instead of a request per menu. The filtering it does with these is cosmetic:
        // `assertCreatableIn` on the create and move routes is what actually decides.
        creatableIn: z.array(z.string()),
        contains: z.array(z.string()),
        offered: z.boolean(),
        referencable: z.boolean(),
        copyable: z.boolean(),
        // The plugin's own context-menu items for this type (ADR 0023). Sent with the listing the
        // sidebar already has, so a row can draw its menu without a request per right-click.
        actions: z.array(containerActionSchema)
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
                iconPaths: descriptor.iconPaths ?? null,
                requiresConfiguration: descriptor.requiresConfiguration,
                configSchema: descriptor.configSchema ?? null,
                secrets: descriptor.secrets,
                structural: descriptor.structural,
                derived: descriptor.derived,
                hiddenBy: descriptor.hiddenBy ?? null,
                openCapture: descriptor.openCapture,
                creatableIn: descriptor.creatableIn,
                contains: descriptor.contains,
                offered: descriptor.offered,
                referencable: descriptor.referencable,
                copyable: descriptor.copyable,
                actions: descriptor.actions
            }));
        }
    );
}

/**
 * The `?ids=` / `?parents=` of a batched read, as every one of them means it.
 *
 * Deduplicated — asking for the same container twice must not cost twice — and capped at
 * {@link CONTENTS_LIMIT} rather than refused, so a caller that asks for too many gets the first
 * hundred rather than a 400 it has to learn to avoid. Ordered as asked, which is what lets the CRDT
 * batch's `remaining` be a suffix the caller can pass straight back.
 */
function askedFor(list: string): string[] {
    return [...new Set(list.split(",").filter(Boolean))].slice(0, CONTENTS_LIMIT);
}
