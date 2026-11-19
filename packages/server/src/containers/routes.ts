import {
    apiErrorSchema,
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
    containerPageSchema,
    containerTextQuerySchema,
    containerTextSchema,
    CONTENTS_LIMIT,
    discardChildrenRequestSchema,
    discardResultSchema,
    idSchema,
    secretStatusSchema,
    secretValuesSchema,
    setSecretsRequestSchema,
    changesQuerySchema,
    firstCopyQuerySchema,
    firstCopySchema,
    changesSchema,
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

    /**
     * What has changed since a watermark (ADR 0103).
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
     * Everything this account can read, for a copy that is starting from nothing (ADR 0103).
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
