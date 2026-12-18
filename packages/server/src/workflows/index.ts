import { readGraph } from "@note/container-model";
import type { WorkflowContainerType, WorkflowNodeTemplate } from "@note/protocol";
import { buildCatalogue, buildContainerTypes } from "./catalogue.js";
import { WorkflowEnablers } from "./enablers.js";
import { WorkflowRunner, type WorkflowRunnerDeps } from "./runner.js";
import { WorkflowSubscriptions } from "./subscriptions.js";
import { buildRegistry } from "../agent/operations/index.js";
import type { AclService } from "../containers/acl.js";
import type { ContainerChangeEvent } from "../containers/service.js";
import { containers, type AgentApprovalRow } from "../db/schema.js";
import { startTick } from "../jobs/queue.js";
import { sql } from "drizzle-orm";

export { WorkflowRunner } from "./runner.js";
export { WorkflowEnablers } from "./enablers.js";
export { WorkflowSubscriptions, nextDue } from "./subscriptions.js";
export { registerWorkflowRoutes } from "./routes.js";

/**
 * Workflows, assembled (ADR 0037).
 *
 * One object so that the composition root wires three hooks rather than nine, and so that the two
 * halves — the runner, which executes, and the subscriptions, which decide who executes — can reach
 * each other without either importing the other's dependencies.
 *
 * ### The three hooks, and why each one is where it is
 *
 * **A settle rewrites the subscriptions.** A workflow's rows in `workflow_trigger` are derived from
 * its graph, and a settle is the moment the graph has stopped changing — so a person dragging a
 * trigger node around does not rewrite the table sixty times a second, and a graph saved in one
 * window is live in every other one a moment later with nothing to press.
 *
 * **A container change fires the platform's own triggers.** `ContainerService.onChange` is where
 * every create, edit, move and restore already passes.
 *
 * **A finished run fires `workflow.finished`**, which is how one graph chains onto the next.
 *
 * **A question in a chat fires `agent.approvalRequested`**, and its end reads what that set off
 * (ADR 0235).
 */
export interface WorkflowsDeps extends WorkflowRunnerDeps {
    acl: AclService;
}

/** The workflow subsystem as the app sees it: the runner, the subscriptions, and the hooks that feed them. */
export class Workflows {
    readonly runner: WorkflowRunner;
    readonly subscriptions: WorkflowSubscriptions;
    /** Who turned each workflow on, and so whom its triggered runs act as (ADR 0112). */
    readonly enablers: WorkflowEnablers;

    constructor(private readonly deps: WorkflowsDeps) {
        this.runner = new WorkflowRunner(deps);
        this.enablers = new WorkflowEnablers({ db: deps.db, acl: deps.acl });
        // Every content write, so the person whose update turns a workflow on is the one recorded.
        deps.crdt.watchWrites(this.enablers.watch);
        this.subscriptions = new WorkflowSubscriptions({
            db: deps.db,
            acl: deps.acl,
            enablers: this.enablers,
            plugins: deps.operations.plugins,
            runner: this.runner,
            log: deps.log
        });
        this.runner.onFinished((event) => this.subscriptions.onWorkflowFinished(event));
        // An answer may land on an instance that never asked the question, so the way back into a
        // parked run is the approval row rather than a promise somebody is holding (ADR 0009).
        deps.approvals.onSettled(async (approval) => {
            await this.runner.onApprovalAnswered(approval.id);
        });
        // A question in a chat is a trigger, and once it is no longer waiting what it set off is read.
        deps.approvals.onAsked((approval) => this.subscriptions.onApprovalRequested(approval));
        deps.approvals.onClosed((approval) => this.onApprovalClosed(approval));
    }

    /**
     * A question in a chat stopped waiting — answered, withdrawn by Stop, or gone with its turn — so
     * the notifications a workflow made about that chat since it was asked are read (ADR 0235). Not
     * while the same person still has another question waiting there: that one is still news.
     *
     * Read rather than deleted: the person built the workflow to be told, and the centre's history
     * of what the assistant asked is theirs to clear.
     */
    private async onApprovalClosed(approval: AgentApprovalRow): Promise<void> {
        if (!approval.chatId || (await this.deps.approvals.waiting(approval.userId, approval.chatId))) {
            return;
        }
        await this.deps.notifications.readAbout(approval.userId, approval.chatId, approval.createdAt);
    }

    /** What the node picker may offer, right now. Also the editor's and the runner's context. */
    async catalogue(): Promise<WorkflowNodeTemplate[]> {
        return buildCatalogue(this.deps.operations.plugins, await buildRegistry(this.deps.operations));
    }

    /** What a `create_container` step may make, what each type takes, and where each may live. */
    async containerTypes(): Promise<WorkflowContainerType[]> {
        return buildContainerTypes(this.deps.operations.types);
    }

    /** Registers the job handlers. A process with no workers still enqueues; it just does not consume. */
    register(): void {
        this.deps.jobs.register("workflow", async ({ runId }) => {
            await this.runner.execute(runId);
        });
        this.deps.jobs.register("workflow.tick", async () => {
            await this.subscriptions.tick();
        });
    }

    /**
     * Starts the heartbeat that fires due schedules, expires abandoned approvals and forgets old
     * delivery keys. Returns the stopper.
     *
     * **A local timer that enqueues a keyed job**, rather than a job that re-enqueues itself or a
     * BullMQ repeatable, and each half of that is deliberate:
     *
     *  - *Keyed*, so that several instances all ticking produce **one** waiting job rather than one
     *    each — which is what stops a schedule firing once per replica.
     *  - *A timer rather than self-re-enqueueing*, because the fallback `InlineJobs` runs a delayed
     *    job as a pending promise, and `idle()` waits for those: a job that re-queued itself for ever
     *    would make every test that waits for the queue to settle hang.
     *
     * The timer is `unref`ed, so it never holds the process open on its own.
     */
    start(interval = 30_000): () => void {
        return startTick(this.deps.jobs, this.deps.log, "workflow.tick", "could not queue the workflow tick", interval);
    }

    /** A `workflow` document has stopped changing: re-derive what it subscribes to. */
    async onSettled(containerId: string, kind: string): Promise<void> {
        if (kind !== "content") {
            return;
        }
        const doc = await this.deps.crdt.document(containerId);
        await this.subscriptions.sync(containerId, readGraph(doc));
    }

    async onContainerChanged(event: ContainerChangeEvent): Promise<void> {
        await this.subscriptions.onContainerChanged(event);
        if (event.change === "restored") {
            await this.resubscribeUnder(event.containerId);
        }
    }

    /**
     * Every workflow at or under a container taken back out of the trash, subscribed again from its graph.
     *
     * A graph that settled while it was in the trash was synced as *trashed* — no rows — and restoring
     * changes no graph, so nothing put them back: the workflow looked restored and never ran again
     * until somebody edited it. Restoring a folder brings back its whole subtree, so the walk is over
     * the subtree and not the one container the event names.
     */
    private async resubscribeUnder(containerId: string): Promise<void> {
        const rows = await this.deps.db.execute<{ id: string }>(sql`
            with recursive subtree as (
                select id, type from ${containers} where id = ${containerId}
                -- union, not union all, so a cycle in parent_id ends the walk (review M3).
                union
                select c.id, c.type from ${containers} c join subtree on c.parent_id = subtree.id
            )
            select id from subtree where type = 'workflow'
        `);
        for (const { id } of rows) {
            try {
                await this.subscriptions.sync(id, readGraph(await this.deps.crdt.document(id)));
            } catch (error) {
                this.deps.log.warn({ err: error, workflow: id }, "could not subscribe a restored workflow");
            }
        }
    }
}
