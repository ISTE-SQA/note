import { readGraph } from "@note/container-model";
import type { WorkflowContainerType, WorkflowNodeTemplate } from "@note/protocol";
import { buildCatalogue } from "./catalogue.js";
import { WorkflowRunner, type WorkflowRunnerDeps } from "./runner.js";
import { WorkflowSubscriptions } from "./subscriptions.js";
import { buildRegistry } from "../agent/operations/index.js";
import type { AclService } from "../containers/acl.js";
import type { ContainerChangeEvent } from "../containers/service.js";

export { WorkflowRunner } from "./runner.js";
export { WorkflowSubscriptions, nextDue } from "./subscriptions.js";
export { buildCatalogue } from "./catalogue.js";
export { allTriggers, payloadMatches, platformTriggers, type TriggerDefinition } from "./triggers.js";
export { registerWorkflowRoutes } from "./routes.js";

/**
 * Workflows, assembled (Note.md §8.2, ADR 0037).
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
 */
export interface WorkflowsDeps extends WorkflowRunnerDeps {
    acl: AclService;
}

export class Workflows {
    readonly runner: WorkflowRunner;
    readonly subscriptions: WorkflowSubscriptions;

    constructor(private readonly deps: WorkflowsDeps) {
        this.runner = new WorkflowRunner(deps);
        this.subscriptions = new WorkflowSubscriptions({
            db: deps.db,
            acl: deps.acl,
            plugins: deps.operations.plugins,
            runner: this.runner,
            log: deps.log
        });
        this.runner.onFinished((event) => this.subscriptions.onWorkflowFinished(event));
        // An answer may land on an instance that never asked the question, so the way back into a
        // parked run is the approval row rather than a promise somebody is holding (ADR 0049).
        deps.approvals.onSettled(async (approval) => {
            await this.runner.onApprovalAnswered(approval.id);
        });
    }

    /** What the node picker may offer, right now. Also the editor's and the runner's context. */
    async catalogue(): Promise<WorkflowNodeTemplate[]> {
        return buildCatalogue(this.deps.operations.plugins, await buildRegistry(this.deps.operations));
    }

    /**
     * What a `create_container` step may make, and what each type takes.
     *
     * The same filter the agent goes through — `offered` is what the "New…" menu shows, and a type
     * the platform never offers through the UI (a `link`, a mirrored message) is not something a
     * workflow should be inviting anybody to create either. The schema is the type's own
     * `agentSchema.create`, which is what `fields.ts` will filter the values against when the step
     * runs: the form asks for exactly what will be accepted.
     */
    async containerTypes(): Promise<WorkflowContainerType[]> {
        const types = await this.deps.operations.types.knownTypes();
        return types
            .filter((descriptor) => descriptor.offered)
            .map((descriptor) => ({
                type: descriptor.type,
                label: descriptor.label,
                ...(descriptor.icon && { icon: descriptor.icon }),
                ...(descriptor.agentSchema?.create && { createSchema: descriptor.agentSchema.create })
            }))
            .sort((left, right) => left.label.localeCompare(right.label));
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
        const timer = setInterval(() => {
            void this.deps.jobs
                .enqueue("workflow.tick", {}, { key: "tick" })
                .catch((error: unknown) => this.deps.log.error({ err: error }, "could not queue the workflow tick"));
        }, interval);
        timer.unref();
        return () => clearInterval(timer);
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
    }
}
