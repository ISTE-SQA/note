import {
    apiErrorSchema,
    idSchema,
    startWorkflowRunRequestSchema,
    triggerFiredRequestSchema,
    triggerFiredResponseSchema,
    workflowCatalogueSchema,
    workflowRunPageSchema,
    workflowRunSchema,
    type WorkflowRun,
    type WorkflowRunNode
} from "@note/protocol";
import { desc, eq, lt, and } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { workflowRunNodes, workflowRuns } from "../db/schema.js";
import { badRequest, forbidden, notFound } from "../http/errors.js";

const idParam = z.object({ id: idSchema });

/**
 * The workflow REST surface (ADR 0037).
 *
 * Five routes, and what is *not* here is the interesting part: **there is no route that writes a
 * graph**. A workflow's content is a CRDT like a document's, so the canvas edits it over the sync
 * socket and this file never sees a node. What is left is the three things a graph cannot answer
 * about itself — what the picker may offer, what has happened, and "run it now" — plus the one door a
 * plugin service knocks on when something it watches happens.
 *
 * Every route resolves permission through the one guard (`requirePermission` behind `AclService`), on
 * the **workflow container**, exactly as a document's routes do. Reading a run needs `view`, and what
 * it read and wrote is shown only to the person it acted as (`toRun`); starting one needs `edit`.
 */
export async function registerWorkflowRoutes(app: FastifyInstance): Promise<void> {
    registerCatalogueRoute(app);
    registerRunHistoryRoute(app);
    registerRunRoute(app);
    registerStartRunRoute(app);
    registerTriggerRoute(app);
}

/** `GET /api/workflows/:id/catalogue`: what the picker may offer. */
function registerCatalogueRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    /**
     * What the node picker may offer, right now.
     *
     * Assembled per request rather than cached: installing a plugin changes the triggers, the
     * capabilities and the actions, and a picker one deploy behind the instance is a picker that
     * offers a container type nobody can create. It doubles as the editor's *context* — the canvas
     * derives every node's ports from it — which is why the templates carry their full port lists.
     */
    routes.get(
        "/api/workflows/:id/catalogue",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["workflows"],
                params: idParam,
                response: { 200: workflowCatalogueSchema, 401: apiErrorSchema, 403: apiErrorSchema }
            }
        },
        async (request) => {
            const userId = request.principal!.userId;
            await app.aclService.require(userId, request.params.id, "view");
            const [templates, models, containerTypes] = await Promise.all([
                app.workflows.catalogue(),
                app.llmProvider.models().catch(() => []),
                app.workflows.containerTypes()
            ]);
            return { templates, models, containerTypes };
        }
    );
}

/** `GET /api/workflows/:id/runs`: a workflow's run history, page by page. */
function registerRunHistoryRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    /**
     * Run history, newest first (ADR 0037: "runs store inputs, per-node outcomes, operation calls and
     * errors").
     *
     * Keyset paging on the run id, which is a uuidv7 and therefore already in time order — so "the
     * next page" cannot drift when a run finishes between two requests, the way an offset would.
     */
    routes.get(
        "/api/workflows/:id/runs",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["workflows"],
                params: idParam,
                querystring: z.object({
                    before: z.string().optional(),
                    limit: z.coerce.number().int().min(1).max(50).default(20)
                }),
                response: { 200: workflowRunPageSchema, 401: apiErrorSchema, 403: apiErrorSchema }
            }
        },
        async (request) => {
            const userId = request.principal!.userId;
            await app.aclService.require(userId, request.params.id, "view");
            const rows = await app.db
                .select()
                .from(workflowRuns)
                .where(
                    request.query.before
                        ? and(eq(workflowRuns.workflowId, request.params.id), lt(workflowRuns.id, request.query.before))
                        : eq(workflowRuns.workflowId, request.params.id)
                )
                .orderBy(desc(workflowRuns.id))
                .limit(request.query.limit + 1);

            const page = rows.slice(0, request.query.limit);
            const nodes = await nodesFor(
                app,
                page.map((row) => row.id)
            );
            return {
                runs: page.map((row) => toRun(row, nodes.get(row.id) ?? [], userId)),
                nextCursor: rows.length > request.query.limit ? (page.at(-1)?.id ?? null) : null
            };
        }
    );
}

/** `GET /api/workflows/:id/runs/:runId`: one run of a workflow. */
function registerRunRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.get(
        "/api/workflows/:id/runs/:runId",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["workflows"],
                params: z.object({ id: idSchema, runId: idSchema }),
                response: { 200: workflowRunSchema, 401: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => {
            const userId = request.principal!.userId;
            await app.aclService.require(userId, request.params.id, "view");
            const [row] = await app.db
                .select()
                .from(workflowRuns)
                .where(and(eq(workflowRuns.id, request.params.runId), eq(workflowRuns.workflowId, request.params.id)))
                .limit(1);
            if (!row) {
                throw notFound("There is no such run.");
            }
            const nodes = await nodesFor(app, [row.id]);
            return toRun(row, nodes.get(row.id) ?? [], userId);
        }
    );
}

/** `POST /api/workflows/:id/runs`: starting a run by hand. */
function registerStartRunRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    /**
     * Run it now.
     *
     * `edit`, not `view`: pressing Run is at least as strong as changing what the graph does. The run
     * acts as the presser (below), so it reaches only what they can. Somebody with `view` on a shared
     * workflow can watch its history and cannot set it going.
     *
     * Answers 202 with the run id. Everything a workflow does is background work by definition, and
     * holding the request open while a model thinks would make the button feel broken.
     */
    routes.post(
        "/api/workflows/:id/runs",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["workflows"],
                params: idParam,
                body: startWorkflowRunRequestSchema,
                response: {
                    202: z.object({ runId: idSchema }),
                    400: apiErrorSchema,
                    401: apiErrorSchema,
                    403: apiErrorSchema
                }
            }
        },
        async (request, reply) => {
            const userId = request.principal!.userId;
            await app.aclService.require(userId, request.params.id, "edit");
            const container = await app.containerService.get(userId, request.params.id);
            if (container?.type !== "workflow") {
                throw badRequest("That container is not a workflow.");
            }
            const runId = await app.workflows.runner.start({
                workflowId: request.params.id,
                // The **person who pressed the button**, not the owner (ADR 0112). It used to be the
                // owner, on the reasoning that a graph's authority should be one person's and
                // readable off the canvas — which made a workflow shared at `edit` a way to read and
                // write everything its owner could: edit the graph to name any of their containers,
                // press Run, read the outputs. A run now acts with exactly the authority of whoever
                // started it, which is the same rule the agent has always followed. A triggered run
                // acts as the person who turned the workflow on, for the same reason; see
                // `subscriptions.ts` and `enablers.ts`.
                userId,
                trigger: {
                    id: "manual",
                    label: "Run by hand",
                    // Which door to pretend came open, when the canvas offered the choice. The runner
                    // checks that it is a trigger and renames the run after it — see `name()` there.
                    ...(request.body.nodeId && { nodeId: request.body.nodeId }),
                    payload: request.body.payload ?? {}
                }
            });
            return reply.code(202).send({ runId });
        }
    );
}

/** `POST /api/plugin/triggers`: the door a plugin service knocks on when its trigger fires. */
function registerTriggerRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    /**
     * A plugin service reporting that one of its triggers fired (ADR 0037 item 5).
     *
     * The service says **what happened and to whom**, never which workflow should hear it: a service
     * that could name a workflow could start one its own user cannot see. Matching, permission and
     * deduplication are all the platform's, in `subscriptions.ts`.
     *
     * Two refusals here and both are about authority rather than shape. A service may only fire a
     * trigger **its own manifest declares**, so `mail` cannot claim `rocketchat.message`; and no
     * service may fire a trigger the *platform* raises, so none of them can claim to have seen a
     * container change.
     */
    routes.post(
        "/api/plugin/triggers",
        {
            preHandler: app.requirePluginService,
            schema: {
                tags: ["plugins"],
                body: triggerFiredRequestSchema,
                response: { 200: triggerFiredResponseSchema, 401: apiErrorSchema, 403: apiErrorSchema }
            }
        },
        async (request) => {
            const service = request.service!;
            const plugin = await app.pluginRegistry.get(service.pluginId);
            const declared = plugin.manifest.triggers.some((trigger) => trigger.id === request.body.triggerId);
            if (!declared) {
                throw forbidden(`${service.pluginId} does not declare a trigger called ${request.body.triggerId}.`);
            }
            if (!(await app.workflows.subscriptions.isExternal(request.body.triggerId))) {
                throw forbidden("That trigger is the platform's, and a plugin cannot raise it.");
            }
            const started = await app.workflows.subscriptions.deliver({
                triggerId: request.body.triggerId,
                userId: request.body.userId,
                containerId: request.body.containerId ?? null,
                payload: request.body.payload,
                ...(request.body.dedupeKey && { dedupeKey: request.body.dedupeKey })
            });
            return { started };
        }
    );
}

/** Each run's node rows, in the order they started, keyed by run id. One query per run. */
async function nodesFor(
    app: FastifyInstance,
    runIds: string[]
): Promise<Map<string, (typeof workflowRunNodes.$inferSelect)[]>> {
    const byRun = new Map<string, (typeof workflowRunNodes.$inferSelect)[]>();
    if (runIds.length === 0) {
        return byRun;
    }
    for (const runId of runIds) {
        const rows = await app.db
            .select()
            .from(workflowRunNodes)
            .where(eq(workflowRunNodes.runId, runId))
            .orderBy(workflowRunNodes.startedAt);
        byRun.set(runId, rows);
    }
    return byRun;
}

/** What a reader who is not a run's own user sees in place of its error (see {@link toRun}). */
const notYourRun = "This run acted as somebody else, so only they can see what it read, wrote and why it failed.";

/**
 * A run row and its nodes as the wire's `WorkflowRun`, tolerating a trigger stored loosely typed —
 * and, for a `viewer` who is not the person the run acted as, without what it read and wrote.
 *
 * A run's outputs hold whatever its user could read, and the history is readable at `view` on the
 * workflow (ADR 0112 left that open; security review 2026-12-14 H5 and the 2026-09-07 M10): so the
 * outputs, the trigger's payload, each step's summary and error, and the run's error are the run's own
 * user's. Anybody else sees that it ran, when, from which trigger, and how each step ended — the
 * canvas falls back to the step's state where a summary is missing.
 */
function toRun(
    row: typeof workflowRuns.$inferSelect,
    nodes: (typeof workflowRunNodes.$inferSelect)[],
    viewer: string
): WorkflowRun {
    const run = wireRun(row, nodes);
    if (row.userId === viewer) {
        return run;
    }
    return {
        ...run,
        trigger: { ...run.trigger, payload: {} },
        nodes: run.nodes.map((node) => ({ ...node, summary: "", outputs: {}, error: null })),
        error: run.error === null ? null : notYourRun
    };
}

/** A run row and its nodes as the wire's `WorkflowRun`, in full. */
function wireRun(row: typeof workflowRuns.$inferSelect, nodes: (typeof workflowRunNodes.$inferSelect)[]): WorkflowRun {
    const trigger = row.trigger;
    return {
        id: row.id,
        workflowId: row.workflowId,
        state: row.state,
        trigger: {
            id: typeof trigger.id === "string" ? trigger.id : "manual",
            label: typeof trigger.label === "string" ? trigger.label : "Started",
            payload:
                trigger.payload !== null && typeof trigger.payload === "object" && !Array.isArray(trigger.payload)
                    ? (trigger.payload as Record<string, unknown>)
                    : {}
        },
        nodes: nodes.map(toRunNode),
        error: row.error,
        startedAt: row.startedAt.toISOString(),
        finishedAt: row.finishedAt?.toISOString() ?? null
    };
}

/** A node row as the wire's `WorkflowRunNode`. */
function toRunNode(row: typeof workflowRunNodes.$inferSelect): WorkflowRunNode {
    return {
        nodeId: row.nodeId,
        kind: row.kind as WorkflowRunNode["kind"],
        label: row.label,
        state: row.state as WorkflowRunNode["state"],
        operation: row.operation,
        risk: row.risk as WorkflowRunNode["risk"],
        summary: row.summary,
        outputs: row.outputs,
        error: row.error,
        startedAt: row.startedAt?.toISOString() ?? null,
        finishedAt: row.finishedAt?.toISOString() ?? null
    };
}
