import {
    apiErrorSchema,
    containerAclSchema,
    containerActionSchema,
    containerCrdtQuerySchema,
    containerCrdtSchema,
    containerPageSchema,
    containerTextQuerySchema,
    containerTextSchema,
    discardChildrenRequestSchema,
    discardResultSchema,
    idSchema,
    secretStatusSchema,
    secretValuesSchema,
    setSecretsRequestSchema,
    writeContainerCrdtRequestSchema,
    writeContainerCrdtResponseSchema,
    writeContentRequestSchema,
    writeContentResponseSchema
} from "@note/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Actor } from "../auth/principal.js";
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

/**
 * The container routes outside the shared operations (`http/operations.ts`, ADR 0138): text, CRDT,
 * the service-only doors, server-written content, secrets, grants and the type listing — registered
 * in that order.
 */
export async function registerContainerRoutes(app: FastifyInstance): Promise<void> {
    registerDocumentReadRoutes(app);
    registerDocumentWriteRoute(app);
    registerServiceRoutes(app);
    registerContentRoutes(app);
    registerSecretRoutes(app);
    registerAclRoutes(app);
    registerContainerTypeRoutes(app);
}

/** A container's text projection and its CRDT snapshot — the two ways to read what it holds. */
function registerDocumentReadRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const containers = app.containerService;
    const acl = app.aclService;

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
}

/** `PUT /api/containers/:id/crdt`: a plugin service writing the content document of its own type. */
function registerDocumentWriteRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const containers = app.containerService;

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
}

/** What only a plugin service may do across its own types: discard a mirror, list by type. */
function registerServiceRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const containers = app.containerService;

    /**
     * Drops what a mirror put under a container, so it can put it there again (ADR 0069).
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
}

// --- content, written by the server (ADR 0010) --------------------------------------------------

/** Markdown written into a container by a service or an editing user (ADR 0010). */
function registerContentRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const containers = app.containerService;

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
}

/*
 * ---------------------------------------------------------------------------------------------
 * The batched reads a copy is made of (ADR 0132).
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

// --- secrets (ADR 0010) -------------------------------------------------------------------------

/** A container's secrets: values for its own service, names and writes for an editor. */
function registerSecretRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const containers = app.containerService;
    const acl = app.aclService;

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
            // The owner's or the service's, never a grantee's (ADR 0112) — see
            // `ContainerService.assertMayConfigure` for what a grantee could otherwise do with it.
            await containers.requireMayConfigure(actorOf(request), request.params.id);
            const row = await containers.row(request.params.id);
            const descriptor = await app.containerTypes.describeType(row.type);
            await app.secrets.set(request.params.id, descriptor.pluginId, request.body.secrets);
            return { names: await app.secrets.names(request.params.id) };
        }
    );
}

// --- sharing ------------------------------------------------------------------------------------

/** `GET /api/containers/:id/acl`: the grants on a container and those it inherits. */
function registerAclRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();
    const acl = app.aclService;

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
}

// --- container types ------------------------------------------------------------------------------

/** `GET /api/container-types`: every known type, or those creatable under one parent. */
function registerContainerTypeRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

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
        // The title is the opening of the text, not a name (the manifest's `titleIsExcerpt`). Sent
        // because the desktop copy ranks its offline search by the same rule, from this listing.
        titleIsExcerpt: z.boolean(),
        // Config paths the listing filter matches besides the title (`filterFields`). Sent because the
        // desktop copy filters a folder offline by the same rule, from this listing.
        filterFields: z.array(z.string()),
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
                titleIsExcerpt: descriptor.titleIsExcerpt,
                filterFields: descriptor.filterFields,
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
