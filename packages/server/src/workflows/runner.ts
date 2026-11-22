import {
    evaluate,
    ExpressionError,
    failedPort,
    plan,
    readGraph,
    truthy,
    workflowSchemaName,
    type NodeContext,
    type Plan,
    type PlannedNode
} from "@note/container-model";
import {
    labelColors,
    workflowGraphSchema,
    type LabelColor,
    type Risk,
    type WorkflowGraph,
    type WorkflowNodeState
} from "@note/protocol";
import { and, eq, inArray, lt } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import { buildCatalogue, buildContainerTypes } from "./catalogue.js";
import {
    duration,
    modelStepLimits,
    ModelTimeout,
    sleep,
    streamWatched,
    worthRetrying,
    type ModelStepLimits
} from "./model-step.js";
import { scopeCheck, scopedOperations, type AgentScope, type ScopeCheck } from "./scope.js";
import { skillsBlock } from "../agent/prompt.js";
import { clockBlock, timeZoneOf } from "../agent/clock.js";
import { allSkills } from "../agent/skills/index.js";
import {
    buildRegistry,
    PullBudget,
    type Operation,
    type OperationContext,
    type OperationDeps,
    type OperationRegistry
} from "../agent/operations/index.js";
import type { ApprovalService } from "../agent/approvals.js";
import type { LlmMessage, LlmProvider, LlmToolCall, LlmToolSpec } from "../agent/provider.js";
import type { CrdtService } from "../crdt/service.js";
import type { Database } from "../db/index.js";
import { workflowRunNodes, workflowRuns } from "../db/schema.js";
import type { Jobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";
import type { NotificationService } from "../shell/notifications.js";

/**
 * The workflow runner (Note.md §8.2, ADR 0037).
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
 * drawn "put this to me" into the graph. See {@link WorkflowRunner.runAsk}.
 */

/** How long a parked run may wait before the answer is presumed to be no. Matches the approval's. */
const parkLifetimeMs = 10 * 60 * 1000;

/** ADR 0035's per-turn allowance, spent across a whole run. */
const pullLimit = 8;

/** A run that does more than this many nodes is looping in a way the planner did not catch. */
const maxNodesPerRun = 500;

/**
 * How many tool rounds one `agent` node may take (ADR 0037).
 *
 * Four, where the chat's is six, and the difference is on purpose: a chat can be watched, interrupted
 * and told "answer now", and a workflow step has none of those. A node that has not finished in four
 * rounds is one whose task wants breaking into two nodes — which is what the canvas is *for*, and a
 * better answer than a step that grinds through a tree on a schedule.
 */
const agentRounds = 4;

/**
 * What an agent node is told about itself.
 *
 * The bound is stated because a model that knows it cannot write will not spend two rounds trying;
 * nothing depends on it having believed this, because `scope.ts` cuts the tool list down and checks
 * every call regardless. Prompt as courtesy, filter as enforcement.
 *
 * The last paragraph is the one that earns its place. Without it a model asked to tidy a folder
 * reports success having done nothing, because "I have finished" is a fluent answer to every
 * instruction; asking for what it *did* makes the empty case visible on the canvas.
 */
function agentSystemPrompt(task: string, scope: AgentScope, skills: string, clock: string): string {
    const authority =
        scope.authority === "write"
            ? "You may read, and you may make changes that do not need anybody's approval. Anything that would need a person to approve it is not available to you — do not plan around it, and say so if the task needs it."
            : "You may only read. Nothing you can call changes anything.";
    const reach =
        scope.reach === "container"
            ? "You are confined to one container and what is under it. Tools that range over everything are not available to you."
            : "You may work anywhere the owner can.";
    return [
        "You are a step in an automated workflow. Nobody is watching it run, and there is no one to ask.",
        // A scheduled step is where "today" matters most and is least checkable: nobody reads the
        // prompt, and a digest dated from the model's training year is wrong without any error.
        clock,
        authority,
        reach,
        "Do the task with the tools you have, then answer in one short paragraph.",
        "Say what you actually did — which things you changed, or that you changed nothing. Do not report success you did not have.",
        // The index, for the same reason a chat gets it and rather more so (ADR 0057): this step has
        // no conversation to work it out in, no person to ask, and a fixed number of rounds to spend.
        // A page read in round one is cheaper here than anywhere else in the product.
        skills,
        `The task is: ${task}`
    ]
        .filter((part) => part)
        .join("\n\n");
}

/**
 * Whether anything is wired to a node's `failed` port (ADR 0149) — which is what turns its failure
 * from the end of the run into a path the run carries on down.
 */
function failureIsWired(planned: Plan, nodeId: string): boolean {
    for (const other of planned.nodes.values()) {
        for (const wires of other.incoming.values()) {
            if (wires.some((wire) => wire.from === nodeId && wire.fromPort === failedPort.id)) {
                return true;
            }
        }
    }
    return false;
}

/** One attempt at a model step: what it came to, and whether asking again could change that. */
interface Attempt {
    outcome: NodeOutcome;
    again: boolean;
}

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

/** What one node produced, and how it went. */
interface NodeOutcome {
    state: WorkflowNodeState;
    summary: string;
    outputs: Record<string, unknown>;
    error?: string;
    operation?: string;
    risk?: Risk;
    /**
     * Set when the node stopped to ask somebody. The run parks and resumes on the answer.
     *
     * Only an `ask` node sets it, since ADR 0035. A `confirm`-class operation on an operate node used
     * to as well, and that was the thing that made a schedule unusable.
     */
    park?: { approvalId: string; question: string; tool: string; risk: Risk; args: Record<string, unknown> };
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

/** What every attempt and round of one agent node shares: its bound, model, tools and opening. */
interface AgentLoop {
    scope: AgentScope;
    model: string;
    tools: LlmToolSpec[];
    byName: Map<string, Operation>;
    check: ScopeCheck;
    opening: LlmMessage[];
    operations: OperationContext;
}

/** Starts runs and walks their graphs; the file comment above is its execution model. */
export class WorkflowRunner {
    /**
     * How long a model step waits and how often it asks again (ADR 0149). A field rather than the
     * constant so that a test can make three attempts take milliseconds.
     */
    modelLimits: ModelStepLimits = modelStepLimits;

    constructor(private readonly deps: WorkflowRunnerDeps) {}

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

        const resolved = this.resolveInputs(node, walk.outputs, done);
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

    // --- inputs ----------------------------------------------------------------------------------

    /**
     * The values on a node's input ports, or `undefined` when the node is not on this path.
     *
     * The rule, once: a wired port needs one upstream that **ran and produced that port**. `control`
     * ports need only that the upstream ran. A port with no wire at all is answered from the node's
     * own `bindings`, which is how a folder picked in the properties panel reaches `parentId`.
     */
    private resolveInputs(
        node: PlannedNode,
        outputs: Record<string, Record<string, unknown>>,
        done: Map<string, { state: WorkflowNodeState; outputs: Record<string, unknown> }>
    ): Record<string, unknown> | undefined {
        const bindings =
            node.node.config.bindings !== null &&
            typeof node.node.config.bindings === "object" &&
            !Array.isArray(node.node.config.bindings)
                ? (node.node.config.bindings as Record<string, unknown>)
                : {};
        const values: Record<string, unknown> = {};

        for (const port of node.shape.inputs) {
            const wires = node.incoming.get(port.id);
            if (!wires || wires.length === 0) {
                if (bindings[port.id] !== undefined && bindings[port.id] !== "") {
                    values[port.id] = bindings[port.id];
                }
                continue;
            }
            let found = false;
            for (const wire of wires) {
                const upstream = done.get(wire.from)?.state;
                // A step that failed fired exactly one port — the one that says so (ADR 0149).
                if (upstream !== "done" && !(upstream === "error" && wire.fromPort === failedPort.id)) {
                    continue;
                }
                /*
                 * A wire fires when its **port** produced something, not merely when its node ran.
                 * That distinction is the whole of control flow: a branch is `done` either way, and
                 * what says which arm was taken is that `then` has a value and `else` does not. The
                 * one exception is `done` itself, which every node has and which carries nothing —
                 * it means "finished", so a node that ran has fired it.
                 */
                if (wire.fromPort === "done") {
                    found = true;
                    break;
                }
                const produced = outputs[wire.from];
                if (produced && wire.fromPort in produced && produced[wire.fromPort] !== undefined) {
                    // Discarded for a control input, which asked whether it happened rather than what.
                    if (port.type !== "control") {
                        values[port.id] = produced[wire.fromPort];
                    }
                    found = true;
                    break;
                }
            }
            if (!found) {
                return undefined;
            }
        }
        return values;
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
                    return this.runTrigger(node, context.run, context.entryNodeId);
                case "container":
                    return await this.runContainer(node, context.run.userId);
                case "read":
                    return await this.runRead(node, inputs, context.run.userId);
                case "analyze":
                    return await this.runAnalyze(node, inputs);
                case "agent":
                    return await this.runAgent(node, inputs, context);
                case "operate":
                    return await this.runOperate(node, inputs, context);
                case "branch":
                    return this.runBranch(node, inputs);
                case "transform":
                    return this.runTransform(node, inputs);
                case "ask":
                    return this.runAsk(node, inputs, context.answered);
                case "notify":
                    return await this.runNotify(node, inputs, context.run);
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { state: "error", summary: "failed", outputs: {}, error: message };
        }
    }

    private runTrigger(
        node: PlannedNode,
        run: typeof workflowRuns.$inferSelect,
        entryNodeId: string | undefined
    ): NodeOutcome {
        if (entryNodeId && entryNodeId !== node.node.id) {
            // A graph with two doors runs the one that was used. The other is skipped rather than
            // fired, or every trigger in the workflow would go off on every run.
            return { state: "skipped", summary: "not this run's trigger", outputs: {} };
        }
        const payload =
            run.trigger.payload !== null && typeof run.trigger.payload === "object"
                ? (run.trigger.payload as Record<string, unknown>)
                : {};
        const outputs: Record<string, unknown> = {};
        for (const port of node.shape.outputs) {
            if (port.type === "control") {
                continue;
            }
            if (payload[port.id] !== undefined) {
                outputs[port.id] = payload[port.id];
            }
        }
        if (outputs.time === undefined && node.shape.outputs.some((port) => port.id === "time")) {
            outputs.time = new Date().toISOString();
        }
        // A trigger with a container configured but none delivered — the Run button on a scheduled
        // graph — falls back to what the node was configured with.
        if (outputs.container === undefined && typeof node.node.config.container === "string") {
            outputs.container = node.node.config.container;
        }
        return { state: "done", summary: String(run.trigger.label ?? "started"), outputs };
    }

    /**
     * A container named on the canvas (ADR 0037).
     *
     * It fetches, which is the whole reason this is a node with a `read` risk rather than a constant
     * substituted into the graph. Two things come of the fetch: the **title** is the one it has now
     * rather than the one it had when somebody dropped it, and a reference to something that has been
     * deleted — or that this run's owner can no longer reach — fails *here*, on the box that names it,
     * instead of three steps later as an operation complaining about an id nobody recognises.
     */
    private async runContainer(node: PlannedNode, userId: string): Promise<NodeOutcome> {
        const containerId = String(node.node.config.container ?? "");
        if (!containerId) {
            return { state: "error", summary: "no container", outputs: {}, error: "This node names no container." };
        }
        const container = await this.deps.operations.containers.get(userId, containerId).catch(() => undefined);
        if (!container) {
            return {
                state: "error",
                summary: "gone",
                outputs: {},
                error: `${node.label} is not there any more, or you cannot reach it.`
            };
        }
        return {
            state: "done",
            summary: container.title || containerId,
            risk: "read",
            outputs: { container: containerId, title: container.title ?? "" }
        };
    }

    private async runRead(node: PlannedNode, inputs: Record<string, unknown>, userId: string): Promise<NodeOutcome> {
        const containerId = String(inputs.container ?? "");
        if (!containerId) {
            return { state: "error", summary: "nothing to read", outputs: {}, error: "No container was given." };
        }
        // The projection door (ADR 0036) — the same text search indexes and the agent reads, so a
        // workflow can never disagree with either about what a container says.
        const projected = await this.deps.operations.text.project(userId, containerId);
        const container = await this.deps.operations.containers.get(userId, containerId);
        void node;
        return {
            state: "done",
            summary: `read ${container?.title ?? containerId}${projected.truncated ? ", truncated" : ""}`,
            risk: "read",
            outputs: {
                text: projected.text,
                title: container?.title ?? "",
                type: container?.type ?? "",
                container: containerId
            }
        };
    }

    /**
     * The model, kept narrow (ADR 0037): it reads, it fills a shape, it calls nothing.
     *
     * The answer is constrained by the author's own JSON Schema through the provider's structured
     * output, so what lands on the ports is the shape the canvas promised rather than a paragraph the
     * next node has to parse. **Reasoning is dropped on the floor here** — it is transcript, not
     * record, and never reaches an output port or the run history.
     */
    private async runAnalyze(node: PlannedNode, inputs: Record<string, unknown>): Promise<NodeOutcome> {
        const schema = node.node.config.schema as Record<string, unknown>;
        const prompt = typeof node.node.config.prompt === "string" ? node.node.config.prompt : "";
        const text = String(inputs.text ?? "");
        if (text.trim() === "") {
            return { state: "error", summary: "nothing to read", outputs: {}, error: "No text was given." };
        }

        const model =
            typeof node.node.config.model === "string" && node.node.config.model.length > 0
                ? node.node.config.model
                : this.deps.provider.defaultModel();

        // Reading and filling a shape changes nothing, so every attempt is safe to repeat.
        return this.withRetries(async (attempt) => {
            let answer = "";
            for await (const event of streamWatched(
                this.deps.provider,
                {
                    model,
                    messages: [
                        {
                            role: "system",
                            content:
                                (prompt || "Read what follows and fill in the answer.") +
                                "\n\nAnswer only with the JSON object asked for. Do not explain it."
                        },
                        { role: "user", content: text }
                    ],
                    tools: [],
                    responseFormat: { name: "answer", schema }
                },
                this.modelLimits,
                attempt
            )) {
                if (event.type === "text") {
                    answer += event.delta;
                }
                // `reasoning` is deliberately ignored, not stored, not returned.
            }

            return analyzeAttempt(node, answer);
        });
    }

    /**
     * The agent node: a task, a bounded tool loop, and an authority the graph declared (ADR 0037).
     *
     * ### Why this is not `AgentRuntime`
     *
     * `agent/runtime.ts` is the *chat's* loop, and almost everything that makes it good there is
     * wrong here: it appends to a chat's message tree, it streams every token to a socket somebody is
     * watching, it compacts a conversation that grows over days, and it parks on a `confirm` to ask
     * the person who is sitting there. A workflow has no chat, no watcher, and nobody to ask. Reusing
     * it would mean inventing a chat container per run and then suppressing four of its five
     * behaviours.
     *
     * What *is* shared is the part that matters: the same {@link OperationRegistry}, the same
     * `riskOf` gate, the same `OperationContext` — so a workflow cannot reach anything the chat
     * cannot, and a plugin that classifies a capability `confirm` is obeyed here without knowing this
     * code exists.
     *
     * ### The bound is a filter, not an instruction
     *
     * The scope is applied in two places, and the prompt is neither of them: the tool list is cut
     * down before the model sees it, and every call is checked against its arguments before it runs
     * (`scope.ts`). The system prompt *describes* the bound so the model does not waste rounds
     * discovering it, but nothing depends on it having read that.
     *
     * ### It ends
     *
     * `agentRounds` bounds the loop, and the last round runs with no tools and an instruction to
     * answer from what it has — the same shape as the chat's, and for the same reason: an agent that
     * cannot finish should produce a short answer saying so, not run until a queue times out.
     */
    private async runAgent(
        node: PlannedNode,
        inputs: Record<string, unknown>,
        context: {
            run: typeof workflowRuns.$inferSelect;
            ctx: { node: NodeContext; registry: OperationRegistry };
            operationContext: OperationContext;
        }
    ): Promise<NodeOutcome> {
        const task = typeof node.node.config.task === "string" ? node.node.config.task.trim() : "";
        if (task === "") {
            return { state: "error", summary: "no task", outputs: {}, error: "This step has no task." };
        }
        const scope: AgentScope = {
            authority: node.node.config.authority === "write" ? "write" : "read",
            reach: node.node.config.reach === "container" ? "container" : "everything",
            ...(typeof inputs.container === "string" && inputs.container.length > 0
                ? { containerId: inputs.container }
                : {})
        };
        if (scope.reach === "container" && !scope.containerId) {
            return {
                state: "error",
                summary: "no container",
                outputs: {},
                error: "This step is confined to a container and none was given."
            };
        }

        const offered = scopedOperations(context.ctx.registry, scope);
        const check = scopeCheck(this.deps.operations, context.operationContext, context.ctx.registry, scope);
        const byName = new Map(offered.map((operation) => [operation.name, operation]));
        const tools: LlmToolSpec[] = offered.map((operation) => ({
            name: operation.name,
            description: operation.description,
            parameters: operation.args
        }));

        const model =
            typeof node.node.config.model === "string" && node.node.config.model.length > 0
                ? node.node.config.model
                : this.deps.provider.defaultModel();
        const opening = await this.agentOpening(task, scope, inputs, context.operationContext.userId);
        const agent: AgentLoop = { scope, model, tools, byName, check, opening, operations: context.operationContext };
        return this.withRetries(async (signal) => this.agentAttempt(agent, signal));
    }

    /** The system prompt (task, bound, skills, clock) and the task as the opening user message. */
    private async agentOpening(
        task: string,
        scope: AgentScope,
        inputs: Record<string, unknown>,
        userId: string
    ): Promise<LlmMessage[]> {
        const material = String(inputs.text ?? "").trim();
        return [
            {
                role: "system",
                content: agentSystemPrompt(
                    task,
                    scope,
                    skillsBlock(await allSkills(this.deps.operations.plugins)),
                    clockBlock(new Date(), await timeZoneOf(this.deps.db, userId))
                )
            },
            {
                role: "user",
                content: material === "" ? task : `${task}\n\n--- What this is about ---\n${material}`
            }
        ];
    }

    /**
     * One attempt of the agent node: up to `agentRounds` rounds of model and tool calls, the last with
     * no tools, judged at the end by whether it said anything.
     */
    private async agentAttempt(agent: AgentLoop, signal: AbortSignal): Promise<Attempt> {
        const messages: LlmMessage[] = [...agent.opening];
        const used: string[] = [];
        /*
         * Asking again is safe while nothing has been done. A read-only agent can only have read;
         * a writing one that has called anything may have changed something, and a retry would
         * change it twice — so its failure is reported, not repeated (ADR 0149).
         */
        const repeatable = () => agent.scope.authority === "read" || used.length === 0;
        let answer = "";
        try {
            for (let round = 0; round < agentRounds; round += 1) {
                const last = round === agentRounds - 1;
                // The last round is given no tools at all, which is what makes the bound
                // produce an answer rather than a truncation.
                const { text, calls } = await this.agentRound(agent.model, messages, last ? [] : agent.tools, signal);
                answer = text.trim() === "" ? answer : text.trim();
                if (calls.length === 0 || last) {
                    break;
                }
                messages.push({ role: "assistant", content: text, toolCalls: calls });
                for (const call of calls) {
                    const result = await this.callForAgent(call, agent.byName, agent.check, agent.operations);
                    if (result.used) {
                        used.push(call.name);
                    }
                    messages.push({ role: "tool", content: result.content, toolCallId: call.id });
                }
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
                again: repeatable() && worthRetrying(error),
                outcome: { state: "error", summary: "the agent failed", outputs: {}, error: message }
            };
        }

        if (answer === "") {
            return {
                again: repeatable(),
                outcome: {
                    state: "error",
                    summary: "no answer",
                    outputs: {},
                    error: "The agent finished without saying anything."
                }
            };
        }
        return {
            again: false,
            outcome: {
                state: "done",
                // What it *did* rather than what it said, because that is the question a replayed
                // canvas is being read to answer. The answer itself is on the port.
                summary: used.length > 0 ? `${used.length} call(s): ${[...new Set(used)].join(", ")}` : "answered",
                outputs: { answer }
            }
        };
    }

    /** One streamed model turn of the agent loop: the text it said and the tool calls it asked for. */
    private async agentRound(
        model: string,
        messages: LlmMessage[],
        tools: LlmToolSpec[],
        signal: AbortSignal
    ): Promise<{ text: string; calls: LlmToolCall[] }> {
        let text = "";
        let calls: LlmToolCall[] = [];
        for await (const event of streamWatched(
            this.deps.provider,
            { model, messages, tools },
            this.modelLimits,
            signal
        )) {
            if (event.type === "text") {
                text += event.delta;
            } else if (event.type === "toolCalls") {
                calls = event.calls;
            }
            // `reasoning` is deliberately ignored, not stored, not returned.
        }
        return { text, calls };
    }

    /**
     * A model step, attempted up to `retryDelaysMs.length + 1` times (ADR 0149).
     *
     * Each attempt has its own cap, `attemptMs`; inside it, `streamWatched` gives up on a model that
     * never starts or goes quiet. An attempt that **throws** is judged by `worthRetrying`; one that
     * comes back with an outcome says for itself whether another try could help.
     *
     * The history says how many tries it took — in the summary on success and in the error on
     * failure — because "failed" after fifteen minutes of trying and "failed" at once are different
     * things to be told at seven in the morning.
     */
    private async withRetries(attempt: (signal: AbortSignal) => Promise<Attempt>): Promise<NodeOutcome> {
        const limits = this.modelLimits;
        const tries = limits.retryDelaysMs.length + 1;
        for (let tried = 1; ; tried += 1) {
            const controller = new AbortController();
            const cap = setTimeout(
                () =>
                    controller.abort(
                        new ModelTimeout(`The model did not finish within ${duration(limits.attemptMs)}.`)
                    ),
                limits.attemptMs
            );
            let result: Attempt;
            try {
                result = await attempt(controller.signal);
            } catch (error) {
                result = {
                    again: worthRetrying(error),
                    outcome: {
                        state: "error",
                        summary: "the model failed",
                        outputs: {},
                        error: error instanceof Error ? error.message : String(error)
                    }
                };
            } finally {
                clearTimeout(cap);
            }

            const { outcome } = result;
            if (outcome.state !== "error") {
                return tried === 1 ? outcome : { ...outcome, summary: `${outcome.summary} (try ${tried})` };
            }
            if (!result.again || tried >= tries) {
                return tried === 1
                    ? outcome
                    : {
                          ...outcome,
                          summary: `${outcome.summary} (${tried} tries)`,
                          error: `Tried ${tried} times. The last time: ${outcome.error ?? outcome.summary}`
                      };
            }
            this.deps.log.warn({ tried, tries, error: outcome.error }, "a workflow model step failed; asking again");
            await sleep(limits.retryDelaysMs[tried - 1] ?? 0);
        }
    }

    /**
     * One tool call from an agent node: checked, run, and turned back into something a model can read.
     *
     * Every failure comes back as a **tool result**, never as a thrown error, and that is the whole
     * design of this function. A refusal is information: told "that container is outside the one this
     * step may work in", a model tries the right one. A run that died on the first refusal would turn
     * every bound into an outage, and the bounds are meant to be ordinary.
     */
    private async callForAgent(
        call: LlmToolCall,
        offered: Map<string, Operation>,
        check: ScopeCheck,
        ctx: OperationContext
    ): Promise<{ content: string; used: boolean }> {
        const operation = offered.get(call.name);
        if (!operation) {
            return { content: `There is no tool called ${call.name} available to this step.`, used: false };
        }
        let args: Record<string, unknown>;
        try {
            const parsed: unknown = JSON.parse(call.arguments || "{}");
            args =
                parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
                    ? (parsed as Record<string, unknown>)
                    : {};
        } catch {
            return { content: "Those arguments were not valid JSON. Try again.", used: false };
        }

        const refusal = await check(operation, args);
        if (refusal) {
            return { content: refusal, used: false };
        }
        try {
            const result = await operation.run(ctx, args);
            return { content: result.detail || result.summary, used: true };
        } catch (error) {
            return { content: `That failed: ${error instanceof Error ? error.message : String(error)}`, used: false };
        }
    }

    /**
     * One operation from the registry, named by the graph (ADR 0035).
     *
     * **`confirm` does not ask here, and that is the whole of ADR 0035.** The class means "a person
     * has to have decided this", and on an operate node a person did: they picked the operation out
     * of the catalogue, wired its arguments, gave the workflow a trigger and turned it on. Asking
     * again at three in the morning re-poses a question that was already answered on the canvas, to
     * somebody who is asleep — and the run then sat parked for ten minutes and came back refused,
     * which is how "delete the drafts older than a week" became a workflow that never worked.
     *
     * `never` is still refused, and refused *here* rather than at authoring time, because the class
     * of a call can be a fact about its arguments.
     *
     * The `agent` node is not this case and keeps the strict rule: nobody wrote down in advance what
     * it would call, so `scope.ts` refuses `confirm` rather than asking (ADR 0037).
     */
    private async runOperate(
        node: PlannedNode,
        inputs: Record<string, unknown>,
        context: {
            run: typeof workflowRuns.$inferSelect;
            ctx: { node: NodeContext; registry: OperationRegistry };
            operationContext: OperationContext;
        }
    ): Promise<NodeOutcome> {
        const name = String(node.node.config.operation ?? "");
        const operation = context.ctx.registry.get(name);
        if (!operation) {
            return { state: "error", summary: "unknown operation", outputs: {}, error: `There is no ${name}.` };
        }

        const args: Record<string, unknown> = {};
        for (const port of node.shape.inputs) {
            if (port.type !== "control" && inputs[port.id] !== undefined) {
                args[port.id] = inputs[port.id];
            }
        }

        const risk = await context.ctx.registry.riskOf(operation, context.operationContext, args);
        if (risk === "never") {
            return {
                state: "error",
                summary: "not permitted",
                outputs: {},
                operation: name,
                risk,
                error: `${name} is not something a workflow may do. It reaches outside this system, or a person has to be the one who did it.`
            };
        }

        const result = await operation.run(context.operationContext, args);
        const value =
            result.value !== null && typeof result.value === "object" && !Array.isArray(result.value)
                ? (result.value as Record<string, unknown>)
                : {};
        const outputs: Record<string, unknown> = {};
        for (const port of node.shape.outputs) {
            if (port.type !== "control" && value[port.id] !== undefined) {
                outputs[port.id] = value[port.id];
            }
        }
        return { state: "done", summary: result.summary, outputs, operation: name, risk };
    }

    private runBranch(node: PlannedNode, inputs: Record<string, unknown>): NodeOutcome {
        const condition = String(node.node.config.condition ?? "value");
        const value = inputs.value;
        let matched: boolean;
        try {
            matched = truthy(evaluate(condition, { ...inputs, value }));
        } catch (error) {
            return {
                state: "error",
                summary: "the condition could not be read",
                outputs: {},
                error: error instanceof ExpressionError ? error.message : String(error)
            };
        }
        // Exactly one arm carries a value; the other is absent, which is what makes everything
        // downstream of it skip.
        return {
            state: "done",
            summary: matched ? "yes" : "no",
            outputs: matched ? { then: value ?? null, matched } : { else: value ?? null, matched }
        };
    }

    private runTransform(node: PlannedNode, inputs: Record<string, unknown>): NodeOutcome {
        const expression = String(node.node.config.expression ?? "");
        try {
            const value = evaluate(expression, inputs);
            return { state: "done", summary: preview(value), outputs: { value } };
        } catch (error) {
            return {
                state: "error",
                summary: "the expression could not be read",
                outputs: {},
                error: error instanceof ExpressionError ? error.message : String(error)
            };
        }
    }

    /**
     * The one step that stops a run on a person, and the only one left (ADR 0035).
     *
     * It asks because somebody drew "put this to me before carrying on" into the graph, which is a
     * different thing from the platform second-guessing an operation the same person picked out of
     * the catalogue three boxes earlier. A run with no `ask` node in it never parks.
     */
    private runAsk(node: PlannedNode, inputs: Record<string, unknown>, answered: boolean | undefined): NodeOutcome {
        const question = String(node.node.config.question ?? "Continue?");
        const value = inputs.value ?? null;
        if (answered === undefined) {
            return {
                state: "awaiting",
                summary: question,
                outputs: {},
                risk: "confirm",
                park: {
                    approvalId: uuidv7(),
                    question,
                    tool: "workflow.ask",
                    risk: "confirm",
                    args: { question, value }
                }
            };
        }
        return {
            state: "done",
            summary: answered ? "yes" : "no",
            outputs: answered ? { then: value } : { else: value }
        };
    }

    private async runNotify(
        node: PlannedNode,
        inputs: Record<string, unknown>,
        run: { userId: string; workflowId: string }
    ): Promise<NodeOutcome> {
        const title = String(inputs.title ?? node.node.config.title ?? "Workflow");
        const body = inputs.body === undefined ? undefined : String(inputs.body);
        const containerId = typeof inputs.container === "string" ? inputs.container : null;
        // A lucide name, trimmed and bounded and otherwise taken at its word — nothing on this side
        // has the icon set to check it against, and the centre falls back to its default glyph for a
        // name the browser cannot resolve.
        const icon = typeof inputs.icon === "string" ? inputs.icon.trim().slice(0, 64) : "";
        const color = paletteColour(inputs.color);
        // Sent as this workflow, so a mute on it silences this graph and no other (ADR 0053).
        await this.deps.notifications.emit({
            userId: run.userId,
            workflowId: run.workflowId,
            kind: "workflow.notify",
            title: clip(title, 200),
            ...(body && { body: clip(body, 2000) }),
            ...(icon && { icon }),
            ...(color && { color }),
            // Only with something to open: a notification about nothing has nothing to be read by.
            readWhenOpened: containerId !== null && node.node.config.readWhenOpened === true,
            containerId
        });
        return { state: "done", summary: clip(title, 120), outputs: {}, risk: "write" };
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
            for (const listener of this.finished) {
                await listener({ runId, workflowId: run.workflowId, userId: run.userId, state }).catch(() => undefined);
            }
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

export { workflowSchemaName };

/**
 * A palette name, or nothing.
 *
 * Anything else is **dropped rather than failed on**. The value may have been computed by a transform
 * or answered by a model — a graph that says `if (overdue) "red" else "grean"` is a typo, and losing
 * the whole notification over it would hide the very thing somebody asked to be told about. The
 * colour is the least important part of the row; the title is the point.
 */
function paletteColour(value: unknown): LabelColor | undefined {
    const name = typeof value === "string" ? value.trim().toLowerCase() : "";
    return (labelColors as readonly string[]).includes(name) ? (name as LabelColor) : undefined;
}

function preview(value: unknown): string {
    if (value === null || value === undefined) {
        return "nothing";
    }
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

/**
 * One analyze attempt's result from the model's whole answer: an object fills the result port and
 * every answer port it names; anything else is an error worth another attempt.
 */
function analyzeAttempt(node: PlannedNode, answer: string): Attempt {
    const parsed = parseJsonObject(answer);
    if (!parsed) {
        return {
            // A model that wandered off the shape once usually keeps to it the next time.
            again: true,
            outcome: {
                state: "error",
                summary: "the model did not answer in the shape",
                outputs: {},
                error: `Expected an object matching the declared shape; got ${answer.slice(0, 200)}`
            }
        };
    }

    const answers = (port: { id: string; type: string }) =>
        port.id !== "result" && port.id !== failedPort.id && port.type !== "control";
    const outputs: Record<string, unknown> = { result: parsed };
    for (const port of node.shape.outputs) {
        if (answers(port) && parsed[port.id] !== undefined) {
            outputs[port.id] = parsed[port.id];
        }
    }
    const first = node.shape.outputs.find(answers);
    return {
        again: false,
        outcome: {
            state: "done",
            summary: first ? String(outputs[first.id] ?? "").slice(0, 120) : "answered",
            outputs
        }
    };
}

/**
 * The object out of a constrained answer.
 *
 * Tolerant of a model that wrapped its JSON in a fence or preceded it with a word, because a gateway
 * that ignores `strict` is a real deployment rather than a hypothetical one — and failing the node
 * over a leading "Sure," would be a worse answer than reading past it.
 */
function parseJsonObject(text: string): Record<string, unknown> | undefined {
    const trimmed = text
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/```$/, "")
        .trim();
    const candidates = [trimmed];
    const first = trimmed.indexOf("{");
    const last = trimmed.lastIndexOf("}");
    if (first >= 0 && last > first) {
        candidates.push(trimmed.slice(first, last + 1));
    }
    for (const candidate of candidates) {
        try {
            const parsed: unknown = JSON.parse(candidate);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                return parsed as Record<string, unknown>;
            }
        } catch {
            continue;
        }
    }
    return undefined;
}

/**
 * At most `max` UTF-16 units of `text`, cut **between characters as a person sees them**.
 *
 * A notification's title and body are bounded, and `slice` cut through whatever was there: an emoji is
 * two units, a flag or a family is several joined, and half of one is drawn as "�" — at the end of a
 * chat message that ended on one, which is where they usually are.
 */
export function clip(text: string, max: number): string {
    if (text.length <= max) {
        return text;
    }
    let kept = "";
    for (const { segment } of new Intl.Segmenter().segment(text)) {
        if (kept.length + segment.length > max) {
            break;
        }
        kept += segment;
    }
    return kept;
}
