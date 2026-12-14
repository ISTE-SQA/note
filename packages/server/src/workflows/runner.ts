import { failedPort, plan, readGraph, type NodeContext, type Plan, type PlannedNode } from "@note/container-model";
import { workflowGraphSchema, type WorkflowGraph, type WorkflowNodeState } from "@note/protocol";
import { and, eq, inArray, lt } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { buildCatalogue, buildContainerTypes } from "./catalogue.js";
import { modelStepLimits, type ModelStepLimits } from "./model-step.js";
import { ModelNodes } from "./runner/model-nodes.js";
import {
    runAsk,
    runBranch,
    runContainer,
    runNotify,
    runOperate,
    runRead,
    runTransform,
    runTrigger
} from "./runner/nodes.js";
import type { NodeOutcome } from "./runner/outcome.js";
import { failureIsWired, resolveInputs } from "./runner/wiring.js";
import {
    buildRegistry,
    PullBudget,
    type OperationContext,
    type OperationDeps,
    type OperationRegistry
} from "../agent/operations/index.js";
import type { ApprovalService } from "../agent/approvals.js";
import type { LlmProvider } from "../agent/provider.js";
import type { CrdtService } from "../crdt/service.js";
import type { Database } from "../db/index.js";
import { containers, workflowRunNodes, workflowRuns } from "../db/schema.js";
import type { Jobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";
import type { NotificationService } from "../shell/notifications.js";

/**
 * The workflow runner (ADR 0037).
 *
 * ### The execution model, in one paragraph
 *
 * A run walks the graph in topological order. A node runs when **every input port that has a wire
 * into it has a value** from an upstream node that ran; if any wired port has nothing, the node is
 * *skipped*, and because a skipped node produces nothing, everything downstream of it is skipped too.
 * That single rule is the whole of control flow: `branch` puts its value on `then` or on `else` and
 * never on both, so one arm carries values and the other is dead — and the two arms rejoining at one
 * input (find-or-create) works because a port takes the first wire whose source actually ran.
 *
 * ### Why a run is a row and not a promise
 *
 * ADR 0037: an approval "must survive being ignored for an hour and must not block the queue while it
 * waits". So a node that needs a person **parks**: outputs so far are written to the run, the state
 * becomes `awaiting`, and the job returns. The answer re-enqueues the run and the walk carries on
 * from where it stopped. Everything else follows — `created` and `pullsSpent` are columns rather than
 * variables, and the graph is stored on the run so a rewire mid-flight cannot change what is being
 * executed.
 *
 * ### Authority
 *
 * Every operation runs as the workflow's **owner**, through the same registry as the agent's
 * — and the gate is asked at a different **time** (ADR 0035). A step somebody dropped on
 * the canvas, named, wired up and switched on is an operation approved in advance: `read`, `write`
 * and `confirm` all run, and `never` is refused. An `agent` node is the opposite case and keeps the
 * strict rule, because nobody wrote down in advance what it would call: `scope.ts` refuses `confirm`
 * outright rather than asking (ADR 0037).
 *
 * The one thing that still stops a run on a person is the **`ask` node**, which is somebody having
 * drawn "put this to me" into the graph. See {@link runAsk}.
 */

/** How long a parked run may wait before the answer is presumed to be no. Matches the approval's. */
const parkLifetimeMs = 10 * 60 * 1000;

/** ADR 0035's per-turn allowance, spent across a whole run. */
const pullLimit = 8;

/** A run that does more than this many nodes is looping in a way the planner did not catch. */
const maxNodesPerRun = 500;

export interface WorkflowRunnerDeps {
    db: Database;
    crdt: CrdtService;
    operations: OperationDeps;
    approvals: ApprovalService;
    notifications: NotificationService;
    provider: LlmProvider;
    jobs: Jobs;
    log: Logger;
}

export interface StartOptions {
    workflowId: string;
    userId: string;
    trigger: { id: string; label: string; nodeId?: string; payload: Record<string, unknown> };
}

/**
 * The state of one walk of {@link WorkflowRunner.execute}: the run as loaded, its plan, and what the
 * walk has settled so far. `walked` counts the nodes visited, against {@link maxNodesPerRun}.
 */
interface Walk {
    runId: string;
    run: typeof workflowRuns.$inferSelect;
    graph: WorkflowGraph;
    ctx: { node: NodeContext; registry: OperationRegistry };
    planned: Plan;
    done: Map<string, { state: WorkflowNodeState; outputs: Record<string, unknown> }>;
    operationContext: OperationContext;
    outputs: Record<string, Record<string, unknown>>;
    entryNodeId: string | undefined;
    walked: number;
}

/** Starts runs and walks their graphs; the file comment above is its execution model. */
export class WorkflowRunner {
    /**
     * How long a model step waits and how often it asks again (ADR 0149). A field rather than the
     * constant so that a test can make three attempts take milliseconds.
     */
    modelLimits: ModelStepLimits = modelStepLimits;

    /** The analyze and agent nodes, reading {@link modelLimits} as it is when they run. */
    private readonly models: ModelNodes;

    constructor(private readonly deps: WorkflowRunnerDeps) {
        this.models = new ModelNodes(deps, () => this.modelLimits);
    }

    /**
     * What is installed, as of right now — the node picker's catalogue, which is also the context the
     * shared node model reads (see `workflow-nodes.ts`). Built per run for the same reason the
     * operation registry is built per turn: a plugin installed since the graph was drawn changes what
     * every `operate` node in it means.
     */
    private async context(): Promise<{ node: NodeContext; registry: OperationRegistry }> {
        const registry = await buildRegistry(this.deps.operations);
        const [templates, containerTypes] = await Promise.all([
            buildCatalogue(this.deps.operations.plugins, registry),
            // The same list the canvas plans against, so a placement the editor underlined in red is
            // one this refuses too (ADR 0037). Two answers to that question is the failure the shared
            // planner exists to prevent.
            buildContainerTypes(this.deps.operations.types)
        ]);
        return { node: { templates, containerTypes }, registry };
    }

    /** The graph a workflow container currently holds. */
    async graphOf(workflowId: string): Promise<WorkflowGraph> {
        const doc = await this.deps.crdt.document(workflowId);
        return readGraph(doc);
    }

    /**
     * Records a run and queues it. Returns the run id immediately — a workflow is background work by
     * definition, and the Run button should not hold a request open while a model is thinking.
     */
    async start(options: StartOptions): Promise<string> {
        const graph = await this.graphOf(options.workflowId);
        const ctx = await this.context();
        const planned = plan(graph, ctx.node);

        const id = uuidv7();
        await this.deps.db.insert(workflowRuns).values({
            id,
            workflowId: options.workflowId,
            userId: options.userId,
            state: "running",
            trigger: { id: options.trigger.id, label: options.trigger.label, payload: options.trigger.payload },
            // The graph as it is *now*. A run is a record of what happened, so it has to be a record
            // of what it happened to — an edit landing mid-run must not change the run's meaning.
            graph: workflowGraphSchema.parse(graph) as unknown as Record<string, unknown>,
            outputs: {},
            created: [],
            pullsSpent: 0
        });
        await this.announceRuns(options.workflowId);

        if (planned.fatal) {
            await this.fail(
                id,
                planned.problems
                    .filter((problem) => problem.fatal)
                    .map((problem) => problem.message)
                    .join(" ")
            );
            return id;
        }

        // The trigger node this run entered by, so the other trigger nodes are skipped rather than
        // all firing at once. Named by the caller when a subscription started it, or when somebody
        // pressed Run and chose which door to pretend came open; otherwise the first node whose
        // configured trigger matches.
        const entry =
            options.trigger.nodeId ??
            planned.triggers.find((node) => node.config.trigger === options.trigger.id)?.id ??
            planned.triggers[0]?.id;
        if (!entry) {
            await this.fail(id, "Nothing starts this workflow. Add a trigger.");
            return id;
        }
        // A named entry must be a **trigger**. A run that could be told to start in the middle would
        // skip the very filters that decide whether it should have started at all — and the caller
        // that names one is a person pressing a button, so this is a race (the node was deleted while
        // the dialog was open) rather than an attack. Refusing is still the only correct answer.
        if (options.trigger.nodeId && !planned.triggers.some((node) => node.id === options.trigger.nodeId)) {
            await this.fail(id, "That step is not a trigger, so a run cannot start there.");
            return id;
        }
        await this.deps.db
            .update(workflowRuns)
            .set({ trigger: { ...this.name(options.trigger, entry, planned, ctx.node), nodeId: entry } })
            .where(eq(workflowRuns.id, id));

        await this.deps.jobs.enqueue("workflow", { runId: id });
        return id;
    }

    /**
     * What the run history calls this run.
     *
     * A run started by hand at a `mail.received` door is not "Run by hand" — it is a *simulation* of a
     * mail arriving, and a history that called it the former would make a person's own test
     * indistinguishable from a real delivery weeks later. So the label follows the door that was used,
     * and says that nothing really happened.
     */
    private name(
        trigger: StartOptions["trigger"],
        entry: string,
        planned: Plan,
        ctx: NodeContext
    ): { id: string; label: string; payload: Record<string, unknown> } {
        const node = planned.triggers.find((candidate) => candidate.id === entry);
        const configured = typeof node?.config.trigger === "string" ? node.config.trigger : undefined;
        if (trigger.id !== "manual" || !configured || configured === "manual") {
            return { id: trigger.id, label: trigger.label, payload: trigger.payload };
        }
        const template = ctx.templates.find((entry) => entry.id === `trigger:${configured}`);
        return {
            id: configured,
            label: `${template?.label ?? configured} (simulated)`,
            payload: trigger.payload
        };
    }

    /**
     * Walks the graph until it finishes or parks. The job handler, and the thing an approval's answer
     * re-enters.
     */
    async execute(runId: string): Promise<void> {
        const [run] = await this.deps.db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).limit(1);
        if (!run || (run.state !== "running" && run.state !== "awaiting")) {
            return;
        }
        const graph = workflowGraphSchema.safeParse(run.graph);
        if (!graph.success) {
            await this.fail(runId, "This run's graph cannot be read back.");
            return;
        }

        const ctx = await this.context();
        const planned = plan(graph.data, ctx.node);
        const done: Walk["done"] = new Map();
        for (const row of await this.deps.db.select().from(workflowRunNodes).where(eq(workflowRunNodes.runId, runId))) {
            done.set(row.nodeId, { state: row.state as WorkflowNodeState, outputs: row.outputs });
        }

        const operationContext: OperationContext = {
            userId: run.userId,
            own: new Set(run.created),
            pulls: new PullBudget(pullLimit)
        };
        for (let spent = 0; spent < run.pullsSpent; spent += 1) {
            operationContext.pulls.spend();
        }

        const walk: Walk = {
            runId,
            run,
            graph: graph.data,
            ctx,
            planned,
            done,
            operationContext,
            outputs: { ...run.outputs },
            entryNodeId: typeof run.trigger.nodeId === "string" ? run.trigger.nodeId : undefined,
            walked: 0
        };

        for (const nodeId of planned.order) {
            if ((await this.step(walk, nodeId)) === "stop") {
                return;
            }
        }

        await this.finish(runId, "done", null);
    }

    /**
     * One node of {@link execute}'s walk: skipped when already settled or off the path, otherwise run
     * and recorded. `"stop"` when the run parked or ended here.
     */
    private async step(walk: Walk, nodeId: string): Promise<"next" | "stop"> {
        const { runId, run, done } = walk;
        const existing = done.get(nodeId);
        if (existing && existing.state !== "pending" && existing.state !== "awaiting") {
            return "next";
        }
        const node = walk.planned.nodes.get(nodeId);
        if (!node) {
            return "next";
        }
        if ((walk.walked += 1) > maxNodesPerRun) {
            await this.fail(runId, "This run visited more steps than a workflow is allowed to.");
            return "stop";
        }

        const resolved = resolveInputs(node, walk.outputs, done);
        if (!resolved) {
            await this.record(runId, node, { state: "skipped", summary: "not on this path", outputs: {} });
            done.set(nodeId, { state: "skipped", outputs: {} });
            return "next";
        }

        // An `ask` node that has already been put to the owner arrives here with its answer in
        // hand — read from the approval row, so a run parked before a restart is answerable after
        // one. A question that is still pending leaves `answered` undefined and the node parks
        // again, which is what a question nobody has answered yet should do. Since ADR 0035 the
        // `ask` node is the only thing that reaches this.
        const answered =
            existing?.state === "awaiting" && run.awaitingApprovalId
                ? (await this.deps.approvals.outcomeOf(run.awaitingApprovalId))?.approved
                : undefined;
        let outcome = await this.runNode(node, resolved, {
            run,
            graph: walk.graph,
            ctx: walk.ctx,
            operationContext: walk.operationContext,
            entryNodeId: walk.entryNodeId,
            answered
        });

        if (outcome.park) {
            await this.park(runId, node, outcome, walk.operationContext);
            return "stop";
        }

        // A model step that failed for good fires `failed` with what went wrong (ADR 0149). It is
        // recorded whether or not anything is wired to it, so the history carries the sentence;
        // only a wire makes it a path rather than the end of the run.
        if (outcome.state === "error" && node.shape.outputs.some((port) => port.id === failedPort.id)) {
            outcome = { ...outcome, outputs: { [failedPort.id]: outcome.error ?? outcome.summary } };
        }
        return this.settle(walk, nodeId, node, outcome);
    }

    /**
     * Writes a node's outcome into the history and the run row, and ends the run on an error nothing
     * is wired to catch.
     */
    private async settle(
        walk: Walk,
        nodeId: string,
        node: PlannedNode,
        outcome: NodeOutcome
    ): Promise<"next" | "stop"> {
        const { runId, outputs, operationContext } = walk;
        await this.record(runId, node, outcome);
        walk.done.set(nodeId, { state: outcome.state, outputs: outcome.outputs });
        outputs[nodeId] = outcome.outputs;
        await this.deps.db
            .update(workflowRuns)
            .set({
                outputs,
                created: [...operationContext.own],
                pullsSpent: operationContext.pulls.spent,
                state: "running",
                awaitingApprovalId: null,
                updatedAt: new Date()
            })
            .where(eq(workflowRuns.id, runId));

        if (
            outcome.state === "error" &&
            node.node.config.continueOnError !== true &&
            !failureIsWired(walk.planned, nodeId)
        ) {
            await this.fail(runId, outcome.error ?? outcome.summary);
            return "stop";
        }
        return "next";
    }

    // --- one node --------------------------------------------------------------------------------

    private async runNode(
        node: PlannedNode,
        inputs: Record<string, unknown>,
        context: {
            run: typeof workflowRuns.$inferSelect;
            graph: WorkflowGraph;
            ctx: { node: NodeContext; registry: OperationRegistry };
            operationContext: OperationContext;
            entryNodeId: string | undefined;
            answered: boolean | undefined;
        }
    ): Promise<NodeOutcome> {
        if (node.shape.problem) {
            return { state: "error", summary: "not configured", outputs: {}, error: node.shape.problem };
        }
        try {
            switch (node.node.kind) {
                case "trigger":
                    return runTrigger(node, context.run, context.entryNodeId);
                case "container":
                    return await runContainer(this.deps.operations, node, context.run.userId);
                case "read":
                    return await runRead(this.deps.operations, node, inputs, context.run.userId);
                case "analyze":
                    return await this.models.runAnalyze(node, inputs);
                case "agent":
                    return await this.models.runAgent(node, inputs, context);
                case "operate":
                    return await runOperate(node, inputs, context);
                case "branch":
                    return runBranch(node, inputs);
                case "transform":
                    return runTransform(node, inputs);
                case "ask":
                    return runAsk(node, inputs, context.answered);
                case "notify":
                    return await runNotify(this.deps.notifications, node, inputs, context.run);
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { state: "error", summary: "failed", outputs: {}, error: message };
        }
    }

    // --- parking and finishing -------------------------------------------------------------------

    /**
     * Stops the run on a person and **lets go of the worker**.
     *
     * The request is asked for without being awaited: the promise's resolution enqueues the run
     * again, and this method returns immediately.
     *
     * Nothing is put in the notification centre beside it, and that is ADR 0053: a notification is
     * something the *user* asked a workflow to send, not something the platform decides to send about
     * a workflow. Nothing is lost by it either — an approval is durable, and `GET /api/agent/approvals`
     * is refetched on every socket that comes up, so a browser opened an hour later still finds the
     * question waiting.
     */
    private async park(
        runId: string,
        node: PlannedNode,
        outcome: NodeOutcome,
        operationContext: OperationContext
    ): Promise<void> {
        const park = outcome.park!;
        await this.record(runId, node, { ...outcome, state: "awaiting" });
        await this.deps.db
            .update(workflowRuns)
            .set({
                state: "awaiting",
                awaitingApprovalId: park.approvalId,
                created: [...operationContext.own],
                pullsSpent: operationContext.pulls.spent,
                updatedAt: new Date()
            })
            .where(eq(workflowRuns.id, runId));

        const [run] = await this.deps.db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).limit(1);
        if (!run) {
            return;
        }

        await this.deps.approvals.request({
            userId: run.userId,
            // Null, and this is the field ADR 0037 said would be expensive to get wrong: an approval
            // is addressed to a *person*, so a workflow needs no second mechanism.
            chatId: null,
            id: park.approvalId,
            tool: park.tool,
            risk: park.risk,
            question: park.question,
            args: park.args
        });
    }

    /**
     * An answer arrived. If this run is the one parked on it, walk again.
     *
     * The node stays `awaiting`, and that is not an oversight: it is how the resumed walk knows
     * *which* node the answer belongs to. `execute` consumes the answer only for a node it finds in
     * that state, so a run that parked on one step cannot have its answer applied to another.
     *
     * Setting it back to `pending` here — the obvious thing, and what this did first — meant the
     * resumed walk found no awaiting node, took `answered` as undefined, and parked again. The run
     * asked the same question for ever and never moved.
     */
    async onApprovalAnswered(approvalId: string): Promise<void> {
        const [run] = await this.deps.db
            .select({ id: workflowRuns.id })
            .from(workflowRuns)
            .where(and(eq(workflowRuns.awaitingApprovalId, approvalId), eq(workflowRuns.state, "awaiting")))
            .limit(1);
        if (!run) {
            return;
        }
        await this.deps.db
            .update(workflowRuns)
            .set({ state: "running", updatedAt: new Date() })
            .where(eq(workflowRuns.id, run.id));
        await this.deps.jobs.enqueue("workflow", { runId: run.id });
    }

    private async record(runId: string, node: PlannedNode, outcome: NodeOutcome): Promise<void> {
        const now = new Date();
        await this.deps.db
            .insert(workflowRunNodes)
            .values({
                runId,
                nodeId: node.node.id,
                kind: node.node.kind,
                label: node.label,
                state: outcome.state,
                operation: outcome.operation ?? null,
                risk: outcome.risk ?? null,
                summary: outcome.summary.slice(0, 500),
                outputs: outcome.outputs,
                error: outcome.error ?? null,
                startedAt: now,
                finishedAt: outcome.state === "awaiting" ? null : now
            })
            .onConflictDoUpdate({
                target: [workflowRunNodes.runId, workflowRunNodes.nodeId],
                set: {
                    state: outcome.state,
                    summary: outcome.summary.slice(0, 500),
                    outputs: outcome.outputs,
                    operation: outcome.operation ?? null,
                    risk: outcome.risk ?? null,
                    error: outcome.error ?? null,
                    finishedAt: outcome.state === "awaiting" ? null : now
                }
            });
    }

    private async fail(runId: string, error: string): Promise<void> {
        await this.finish(runId, "error", error);
    }

    /** Ends a run and tells anything listening — which is how `workflow.finished` chains graphs. */
    private async finish(runId: string, state: "done" | "error" | "cancelled", error: string | null): Promise<void> {
        const now = new Date();
        await this.deps.db
            .update(workflowRuns)
            .set({ state, error, finishedAt: now, awaitingApprovalId: null, updatedAt: now })
            .where(eq(workflowRuns.id, runId));
        const [run] = await this.deps.db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).limit(1);
        if (run) {
            await this.announceRuns(run.workflowId);
            for (const listener of this.finished) {
                await listener({ runId, workflowId: run.workflowId, userId: run.userId, state }).catch(
                    (error: unknown) => {
                        // The run is finished whatever a listener does; a chained graph that did not start
                        // is worth a line.
                        this.deps.log.warn({ err: error, runId }, "a run-finished listener failed");
                    }
                );
            }
        }
    }

    /**
     * Tells every open view of a workflow that its run history changed — a run began or ended — as an
     * `updated` change of the workflow container, through the fan-out every structural change takes.
     *
     * **Announced, not written.** A run is not an edit of the workflow: touching the row would move its
     * modification time on every run and reorder every listing sorted by it. So the row is pushed as it
     * is, and the nudge after it is what a Runs tab re-reads on. Only a run's start and its end, never
     * a step: a running run is followed by the tab's own poll, and that is enough for a few seconds of
     * progress. A window whose socket was down when it happened re-reads on `shell.reconnected`.
     *
     * Never throws: the run happened whatever the announcement does, and a missing one costs a view
     * that is out of date until it is reopened, which is where it was before this existed.
     */
    private async announceRuns(workflowId: string): Promise<void> {
        try {
            const [row] = await this.deps.db
                .select({ parentId: containers.parentId, deletedAt: containers.deletedAt })
                .from(containers)
                .where(eq(containers.id, workflowId))
                .limit(1);
            if (row && !row.deletedAt) {
                this.deps.operations.containers.announce({
                    containerId: workflowId,
                    parentId: row.parentId,
                    change: "updated"
                });
            }
        } catch (error) {
            this.deps.log.warn({ err: error, workflowId }, "could not announce a workflow's runs");
        }
    }

    private readonly finished = new Set<
        (event: { runId: string; workflowId: string; userId: string; state: string }) => Promise<void>
    >();

    onFinished(
        listener: (event: { runId: string; workflowId: string; userId: string; state: string }) => Promise<void>
    ): () => void {
        this.finished.add(listener);
        return () => this.finished.delete(listener);
    }

    /**
     * Fails runs that have been parked longer than an answer could still arrive for.
     *
     * A restart drops the in-memory approval, so without this a run would sit in `awaiting` for ever
     * and the history would read as "still going" about something nothing is going to finish. Run
     * from the same periodic job that fires the schedules.
     */
    async sweep(): Promise<number> {
        const stale = await this.deps.db
            .select({ id: workflowRuns.id })
            .from(workflowRuns)
            .where(
                and(
                    inArray(workflowRuns.state, ["awaiting"]),
                    lt(workflowRuns.updatedAt, new Date(Date.now() - parkLifetimeMs - 60_000))
                )
            );
        for (const run of stale) {
            await this.fail(run.id, "Nobody answered in time, so this run stopped.");
        }
        return stale.length;
    }
}
