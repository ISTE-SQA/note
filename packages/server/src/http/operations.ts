import {
    apiErrorSchema,
    blobSchema,
    changesQuerySchema,
    changesSchema,
    childrenBatchQuerySchema,
    childrenQuerySchema,
    containerIdsQuerySchema,
    crdtBatchQuerySchema,
    CRDT_BATCH_BYTES,
    firstCopyQuerySchema,
    firstCopySchema,
    readChildrenBatchResponseSchema,
    readContainerBlobListsResponseSchema,
    readContainerTextsResponseSchema,
    readCrdtBatchResponseSchema,
    type Blob,
    type ContainerCrdt,
    type ContainerPage,
    type ContainerText,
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
    isPlatformAction,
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
import type { Actor, ServicePrincipal } from "../auth/principal.js";
import { IdempotencyStore } from "../plugins/idempotency.js";
import { absentIfNotFound, forbidden, isNotFound } from "./errors.js";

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
    /** The OpenAPI tag the HTTP route is listed under, when it is not the obvious one. */
    readonly tag?: string | undefined;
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
    tag?: string;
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
        tag: spec.tag,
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
    return [...new Set(list.split(",").filter((id) => isContainerId(id)))].slice(0, CONTENTS_LIMIT);
}

/**
 * Whether a batch entry can name a container at all. Anything else is left out like an id that
 * names nothing: put in the query it is not a miss but a malformed uuid, which the database refuses
 * for the whole batch.
 */
function isContainerId(id: string): boolean {
    return idSchema.safeParse(id).success;
}

/**
 * The batched texts for a **service**: its own containers only, one guard per id, the rule the single
 * route applies (ADR 0010). Refused ids are left out rather than failing the batch, which is what the
 * user form does with an id the user may not read.
 */
async function projectOwn(
    app: FastifyInstance,
    service: ServicePrincipal,
    asked: readonly string[]
): Promise<Map<string, ContainerText>> {
    const found = new Map<string, ContainerText>();
    for (const id of asked) {
        const text = await app.aclService
            .requireService(service, id)
            .then(() => app.textProjection.projectForOwnService(id))
            .catch((error: unknown) => {
                // A refusal is left out silently; a projection that failed is left out too, as the
                // user form does, but said so.
                if (!isNotFound(error)) {
                    app.log.debug({ err: error, containerId: id }, "a container's text could not be projected");
                }
                return undefined;
            });
        if (text) {
            found.set(id, text);
        }
    }
    return found;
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
                // Only "not there, or not yours" is left out; any other failure fails the batch.
                ids.map(async (id) => app.containerService.get(actor, id).catch(absentIfNotFound))
            );
            return ok({ items: items.filter((item) => item !== undefined) });
        }
    }),

    /**
     * The markdown back out again, for a reader that will not edit it.
     *
     * The alternative is the CRDT socket, and for a mirrored transcript that is the wrong instrument:
     * a chat room with fifty messages would open fifty live documents to read text that only ever
     * changes when somebody else's server says it did. `/text` is not the same thing — that is the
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
                        // A container that is gone is left out; a failing read fails the batch.
                        const row = await app.containerService.row(id).catch(absentIfNotFound);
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

    // --- the desktop copy's walk (ADR 0103, ADR 0138) ------------------------------------------------
    //
    // Batched reads, and the large ones: a page of the first copy is a thousand rows and a page of
    // snapshots up to `CRDT_BATCH_BYTES`. On the socket they go in pieces under the socket's answer
    // window (`ws/requests.ts`), so a live frame never waits behind more than that window of them.

    /**
     * What has changed since a watermark (ADR 0103).
     *
     * **It is the answer to a question the desktop copy could not ask.** Its walk re-fetched every
     * container's document on every pass — 80,000 requests on the development instance to find the
     * 563 containers that have a document at all — because nothing let it say what it already held.
     * One number now does: `container.rev` and `crdt_update.seq` draw from the same sequence, so a
     * reader remembers one watermark and asks one question.
     *
     * A reader with no watermark is not served by this and should ask {@link containerFirstCopy}
     * instead: a feed reports what changed, and "everything there is" is a different question — asked
     * of the ACL rather than of the clock.
     */
    containerChanges: operation({
        responses: { 200: changesSchema },
        query: changesQuerySchema,
        run: async (app, actor, { query }) => ok(await app.changes.since(personOf(actor), query.since, query.limit))
    }),

    /**
     * Everything this account can read, for a copy that is starting from nothing (ADR 0103).
     *
     * The other half of the feed above, and the reason `since=0` is documented as not being a first
     * copy: that scan is over the instance's clock, so a reader holding nothing pages through
     * everybody else's churn to reach its own — about 1,250 pages on the development instance. This
     * one is scoped by the ACL before it is paged, so the cost is a fact about the reader.
     *
     * `all` rather than `sync` because it says what it answers: this is not a protocol, it is a listing
     * with no parent.
     */
    containerFirstCopy: operation({
        responses: { 200: firstCopySchema },
        query: firstCopyQuerySchema,
        run: async (app, actor, { query }) => ok(await app.changes.firstCopy(personOf(actor), query.after, query.limit))
    }),

    /**
     * A page of children for many parents at once.
     *
     * `limit` is per parent, and each parent gets its own `nextCursor`: a parent with more children
     * than fit is paged individually by the caller afterwards. A cursor shared across parents would
     * make the answer's size depend on which parents were listed together, which is the property this
     * route exists to remove.
     */
    containerChildrenBatch: operation({
        responses: { 200: readChildrenBatchResponseSchema, 400: apiErrorSchema },
        query: childrenBatchQuerySchema,
        services: true,
        run: async (app, actor, { query }) => {
            const parents = askedFor(query.parents);
            const items: (ContainerPage & { id: string })[] = [];
            // In batches, as the batched body read does and for the same reason: a hundred keyset
            // queries starting together would hold the database pool for the length of the read.
            for (let index = 0; index < parents.length; index += 16) {
                const found = await Promise.all(
                    parents.slice(index, index + 16).map(async (id) => {
                        const page = await app.containerService
                            .children(actor, id, { limit: query.limit, includeDeleted: false })
                            // Only "not there, or not yours" is left out; any other failure fails the batch.
                            .catch(absentIfNotFound);
                        return page ? { id, ...page } : undefined;
                    })
                );
                items.push(...found.filter((entry) => entry !== undefined));
            }
            return ok({ items });
        }
    }),

    /**
     * The text projection for many containers at once.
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
    containerTexts: operation({
        responses: { 200: readContainerTextsResponseSchema, 400: apiErrorSchema },
        query: containerIdsQuerySchema,
        services: true,
        run: async (app, actor, { query }) => {
            const asked = askedFor(query.ids);
            const found =
                typeof actor === "string"
                    ? await app.textProjection.projectMany(actor, asked)
                    : await projectOwn(app, actor.service, asked);
            // In the order asked, and short where a container was refused or could not be projected —
            // the same answer the per-container `catch` this replaced produced.
            const items: (ContainerText & { id: string })[] = [];
            for (const id of asked) {
                const text = found.get(id);
                if (text) {
                    items.push({ id, ...text });
                }
            }
            return ok({ items });
        }
    }),

    /**
     * Which blobs each of many containers references (ADR 0132).
     *
     * Almost always the empty list, which is exactly why one container at a time was waste: the
     * desktop walk spent a request per container to be told "none" for all but a few hundred of them.
     * A container the caller may not read is left out rather than reported — the rule every batched
     * read follows.
     */
    containerBlobsBatch: operation({
        responses: { 200: readContainerBlobListsResponseSchema, 400: apiErrorSchema },
        query: containerIdsQuerySchema,
        services: true,
        tag: "blobs",
        run: async (app, actor, { query }) => {
            const ids = askedFor(query.ids);
            /*
             * **One walk and one query for the hundred** (ADR 0132).
             *
             * This was sixteen concurrent `listForContainer` calls at a time, each of which is a
             * permission walk to the root and a join — a hundred of both for a question that is one
             * of each. `listEachContainer` is the form written for the socket push, which had this
             * reasoning first. It was the most expensive route left: 338ms for a hundred containers,
             * against 101ms for their text projections.
             *
             * A **service** actor keeps the loop: its reach is by container type rather than by
             * an ACL, so there is no set to filter and no walk to share.
             */
            if (typeof actor === "string") {
                const listings = await app.blobService.listEachContainer(actor, ids);
                return ok({
                    items: ids.flatMap((id) => {
                        const found = listings.get(id);
                        return found ? [{ id, blobs: found }] : [];
                    })
                });
            }
            const items: { id: string; blobs: Blob[] }[] = [];
            // Sixteen at a time, as the batched container reads do: a hundred listings starting
            // together would hold the database pool for the length of the read.
            for (let index = 0; index < ids.length; index += 16) {
                const found = await Promise.all(
                    ids.slice(index, index + 16).map(async (id) => {
                        // Only "not there, or not this service's" is left out; any other failure fails the batch.
                        const blobsOf = await app.blobService.listForContainer(actor, id).catch(absentIfNotFound);
                        return blobsOf ? { id, blobs: blobsOf } : undefined;
                    })
                );
                items.push(...found.filter((entry) => entry !== undefined));
            }
            return ok({ items });
        }
    }),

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
    containerCrdtBatch: operation({
        responses: { 200: readCrdtBatchResponseSchema, 400: apiErrorSchema },
        query: crdtBatchQuerySchema,
        services: true,
        run: async (app, actor, { query }) => {
            const asked = askedFor(query.ids);
            /*
             * **The guard and the rows once, for the batch.**
             *
             * This was inside the loop below — an ACL walk to the root and a row read per container,
             * in series, before the export that is the actual work. Measured on the development
             * instance: 2.47 queries and 2.4ms per container, of which the export is a fraction. The
             * same fault the batched texts had, and the same fix: a route that batches its wire and
             * not its lookups has not batched anything.
             *
             * The **export** stays one at a time, because the budget below decides how far down the
             * list to go and a concurrent read cannot be un-spent.
             */
            const levels = await app.aclService.resolveActorMany(actor, asked);
            const rows = await app.containerService.rows(asked.filter((id) => levels.has(id)));
            const types = await app.containerTypes.knownTypes();
            const schemas = new Map(types.map((descriptor) => [descriptor.type, descriptor.crdtSchema ?? null]));

            const readSnapshot = async (id: string): Promise<ContainerCrdt | undefined> => {
                const row = rows.get(id);
                // Absent means refused above, gone, or of a type this instance does not know — the
                // three the per-container reads answered by throwing, and the loop by skipping.
                if (!row || !schemas.has(row.type)) {
                    return undefined;
                }
                const bytes = await app.crdtService.exportFrom(id, query.kind, undefined);
                return { snapshot: Buffer.from(bytes).toString("base64"), schema: schemas.get(row.type) ?? null };
            };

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
                    return ok({ items, remaining: asked.slice(at) });
                }
                const snapshot = await readSnapshot(id).catch((error: unknown) => {
                    // Skipped rather than fatal, so one document that cannot be exported does not stop
                    // every copy at it; but the copy is now short of it, which someone should hear about.
                    app.log.warn(
                        { err: error, containerId: id },
                        "could not export a container's snapshot for a batch"
                    );
                    return undefined;
                });
                if (!snapshot) {
                    continue;
                }
                spent += snapshot.snapshot.length;
                items.push({ id, ...snapshot });
            }
            return ok({ items, remaining: [] });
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
     * design. This asks somebody else's server, through the plugin that holds its credentials,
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
     * **forwarding**, because the browser is held to `connect-src 'self'` and could not reach the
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
            // `container.toText`, `.search`, `.mirror`, `.export` are sent by the platform after a check
            // of its own (a ticket, the upstream-search switch), and a service answers them as though it
            // was made. From here they would cost `edit` on a container the caller chose (M1).
            if (isPlatformAction(body.action)) {
                throw forbidden("That action is the platform's own and cannot be called directly");
            }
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
                tags: [entry.tag ?? (op.startsWith("plugin") ? "plugins" : "containers")],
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
