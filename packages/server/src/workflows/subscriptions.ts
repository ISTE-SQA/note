import type { WorkflowGraph } from "@note/protocol";
import { and, eq, inArray, isNotNull, isNull, lt, lte, notInArray } from "drizzle-orm";
import type { WorkflowEnablers } from "./enablers.js";
import { allTriggers, payloadMatches, type TriggerDefinition } from "./triggers.js";
import type { StartOptions, WorkflowRunner } from "./runner.js";
import type { AclService } from "../containers/acl.js";
import type { ContainerChangeEvent } from "../containers/service.js";
import type { Database, Transaction } from "../db/index.js";
import { containers, workflowTriggerDeliveries, workflowTriggers, type AgentApprovalRow } from "../db/schema.js";
import type { Logger } from "../logger.js";
import type { PluginRegistry } from "../plugins/registry.js";

/**
 * Who is listening, and what happens when something fires (ADR 0037 item 5).
 *
 * ### Subscriptions are derived, never written
 *
 * A workflow's rows in `workflow_trigger` are a projection of its graph, rebuilt whenever the graph
 * settles. Nothing else writes them. That is what makes "delete the trigger node", "turn the workflow
 * off" and "put the workflow in the trash" all mean the same thing to delivery (the last checked when a
 * run would start, since the trash changes no graph), with no second place to keep in step — and it is why the enable switch is a property of the *graph* rather than a column
 * somewhere: one source of truth, one write path.
 *
 * ### A delivery is matched, permitted, deduplicated, then run
 *
 * In that order, and each step is refusing something different. **Matched**: every filter the person
 * configured has to hold. **Permitted**: the person the run acts as has to be able to read the
 * container it is about — a plugin service reports a mail for a user, and a graph belonging to
 * somebody else must not see it because they happen to subscribe to the same trigger — and must still
 * be the workflow's enabler, with `edit` on it and an account that is not disabled. **Deduplicated**: a
 * mirror that re-reports the same message after a reconnect is one occurrence, not two runs. Only then
 * is a run started, and from there `runner.ts` owns it.
 *
 * ### A triggered run acts as the person who turned the workflow on
 *
 * Not as its owner (ADR 0112, security review 2026-12-14 H5). The owner was the answer while
 * `enabled` lived in a graph any `edit` grantee could write, and a created container takes its
 * parent's owner — so `edit` on any folder was enough to make a workflow there, turn it on and have it
 * run with everything the folder's owner could reach. `enablers.ts` records the person whose update
 * flipped `enabled`, and a subscription carries them. An owner who turns on a graph a grantee drew has
 * chosen to run it as themselves; a grantee who turns on one in the owner's folder runs it with their
 * own reach. When the enabler loses `edit` or their account is disabled, the workflow stops: nobody
 * else's authority stands in.
 */

/** How long a delivery key is remembered. Long enough to outlive a mirror's reconnect loop. */
const dedupeWindowMs = 60 * 60 * 1000;

/**
 * The most runs one delivery may start.
 *
 * A cap rather than a hope: `workflow.finished` makes graphs chainable, so a delivery that fanned out
 * without a bound is one mis-drawn pair of workflows away from a loop that never stops. The cap is
 * generous — nobody has forty workflows on one trigger — and it is logged when it bites.
 */
const maxRunsPerDelivery = 40;

export interface DeliveryRequest {
    triggerId: string;
    /** The user the occurrence is about. Only their workflows hear it. */
    userId: string;
    containerId?: string | null;
    payload: Record<string, unknown>;
    dedupeKey?: string;
}

export interface SubscriptionsDeps {
    db: Database;
    acl: AclService;
    enablers: WorkflowEnablers;
    plugins: PluginRegistry;
    runner: WorkflowRunner;
    log: Logger;
}

/** Derives each workflow's trigger subscriptions from its graph, and starts the runs a fired trigger matches. */
export class WorkflowSubscriptions {
    constructor(private readonly deps: SubscriptionsDeps) {}

    /**
     * Rewrites one workflow's subscriptions from its graph.
     *
     * Called on every settle of a `workflow` document, and on a container change that could make the
     * workflow unreachable (a delete, a move into the trash). A workflow that is disabled, trashed,
     * ownerless, or on with no enabler who may still run it ends up with no rows at all, which is the
     * same state as never having had any. A disabled one also forgets its enabler, so whoever turns it
     * on next is the one recorded, whichever path wrote the `false`.
     */
    async sync(workflowId: string, graph: WorkflowGraph): Promise<number> {
        const [container] = await this.deps.db
            .select({ ownerId: containers.ownerId, deletedAt: containers.deletedAt, type: containers.type })
            .from(containers)
            .where(eq(containers.id, workflowId))
            .limit(1);

        if (container?.type === "workflow" && !graph.enabled) {
            await this.deps.enablers.clear(workflowId);
        }
        const live = container && container.type === "workflow" && !container.deletedAt && container.ownerId;
        const enabler = live && graph.enabled ? await this.deps.enablers.active(workflowId) : undefined;
        const wanted = enabler ? graph.nodes.filter((node) => node.kind === "trigger") : [];

        const now = new Date();
        const definitions = await allTriggers(this.deps.plugins);
        const rows = wanted.flatMap((node) => {
            const triggerId = typeof node.config.trigger === "string" ? node.config.trigger : "";
            const definition = definitions.find((candidate) => candidate.id === triggerId);
            if (!definition) {
                return [];
            }
            const config = configOf(node.config);
            return [
                {
                    workflowId,
                    nodeId: node.id,
                    triggerId,
                    userId: enabler!,
                    config
                }
            ];
        });

        await this.deps.db.transaction((tx) => writeSubscriptions(tx, workflowId, rows, now));

        return rows.length;
    }

    /**
     * Delivers one occurrence. Returns how many runs it started.
     *
     * Zero is the ordinary answer and never an error: most mails match nothing, and a caller that
     * treated "nobody was listening" as a failure would fill the log with the normal case.
     */
    async deliver(request: DeliveryRequest): Promise<number> {
        if (request.dedupeKey && !(await this.claim(request.triggerId, request.dedupeKey))) {
            return 0;
        }

        const subscriptions = await this.deps.db
            .select()
            .from(workflowTriggers)
            .where(and(eq(workflowTriggers.triggerId, request.triggerId), eq(workflowTriggers.userId, request.userId)));

        const definitions = await allTriggers(this.deps.plugins);
        const definition = definitions.find((candidate) => candidate.id === request.triggerId);
        const live = await this.liveWorkflows(subscriptions.map((subscription) => subscription.workflowId));
        let started = 0;

        for (const subscription of subscriptions) {
            if (!live.has(subscription.workflowId)) {
                continue;
            }
            if (started >= maxRunsPerDelivery) {
                this.deps.log.warn(
                    { trigger: request.triggerId, user: request.userId },
                    "a trigger matched more workflows than one delivery may start"
                );
                break;
            }
            if (!payloadMatches(subscription.config, request.payload, definition?.configSchema)) {
                continue;
            }
            if (!(await this.permitted(subscription.userId, subscription.config, request.containerId ?? null))) {
                continue;
            }
            if (!(await this.actsAsEnabler(subscription))) {
                continue;
            }
            try {
                await this.deps.runner.start(deliveredStart(subscription, request, definition));
                started += 1;
            } catch (error) {
                this.deps.log.error(
                    { err: error, workflow: subscription.workflowId },
                    "a workflow could not be started"
                );
            }
        }
        return started;
    }

    /**
     * The workflows among these that are not in the trash.
     *
     * A workflow's rows are rebuilt when its graph settles, and putting it in the trash changes no
     * graph — nor does trashing the folder it is in, which marks the whole subtree. So the rows of a
     * trashed workflow stayed, and it went on running on every trigger it had: a pipeline deleted and
     * built again ran twice. Asked here, at the moment of starting, rather than kept in step with the
     * trash, because a workflow restored from it should simply work again.
     */
    private async liveWorkflows(ids: string[]): Promise<Set<string>> {
        if (ids.length === 0) {
            return new Set();
        }
        const rows = await this.deps.db
            .select({ id: containers.id })
            .from(containers)
            .where(and(inArray(containers.id, [...new Set(ids)]), isNull(containers.deletedAt)));
        return new Set(rows.map((row) => row.id));
    }

    /**
     * Whether a subscription's user is still the one its workflow may act as: still its recorded
     * enabler, still holding `edit` on it, account not disabled. Asked at the moment of starting, as
     * {@link liveWorkflows} is, because a revoke, a disabled account or a flip whose settle has not
     * come yet changes no row here.
     */
    private async actsAsEnabler(subscription: Subscription): Promise<boolean> {
        return (await this.deps.enablers.active(subscription.workflowId)) === subscription.userId;
    }

    /**
     * Whether this subscription may hear about this container.
     *
     * Two questions, and both are the enabler's rather than the emitter's. The **ACL** one is the guard
     * every read goes through: a workflow may only be told about a container its enabler can see, so a
     * plugin service reporting a mail for one user cannot start another user's graph. The
     * **`parentId`** one is the filter the person configured — "only things inside this folder" — and
     * it is answered here rather than in `payloadMatches` because it needs the containment tree.
     */
    private async permitted(
        userId: string,
        config: Record<string, unknown>,
        containerId: string | null
    ): Promise<boolean> {
        const scope = typeof config.parentId === "string" && config.parentId.length > 0 ? config.parentId : null;
        const only =
            typeof config.containerId === "string" && config.containerId.length > 0 ? config.containerId : null;

        if (only && only !== containerId) {
            return false;
        }
        if (!containerId) {
            // A trigger about nothing in particular — a schedule. Nothing to check.
            return scope === null;
        }
        if (!(await this.deps.acl.resolve(userId, containerId))) {
            return false;
        }
        if (scope && !(await this.within(containerId, scope))) {
            return false;
        }
        return true;
    }

    /** Whether `containerId` is `ancestorId` or lies beneath it. Walks parents; the tree is shallow. */
    private async within(containerId: string, ancestorId: string): Promise<boolean> {
        let current: string | null = containerId;
        for (let depth = 0; current && depth < 64; depth += 1) {
            if (current === ancestorId) {
                return true;
            }
            const [row]: { parentId: string | null }[] = await this.deps.db
                .select({ parentId: containers.parentId })
                .from(containers)
                .where(eq(containers.id, current))
                .limit(1);
            current = row?.parentId ?? null;
        }
        return false;
    }

    /** Writes the delivery key, and answers whether this is the first time we have seen it. */
    private async claim(triggerId: string, dedupeKey: string): Promise<boolean> {
        const inserted = await this.deps.db
            .insert(workflowTriggerDeliveries)
            .values({ triggerId, dedupeKey })
            .onConflictDoNothing()
            .returning({ dedupeKey: workflowTriggerDeliveries.dedupeKey });
        return inserted.length > 0;
    }

    // --- the platform's own triggers --------------------------------------------------------------

    /**
     * A container changed, so `container.created` and `container.changed` fire.
     *
     * Addressed to the container's **owner**, which is how a per-user trigger is derived from an event
     * the platform raises for everybody, and heard by the workflows that owner turned on. Somebody
     * else's workflow watching a folder they share — a grantee's, even one in the owner's folder — still
     * hears nothing, and that is the conservative answer: a graph acting on a document because a
     * colleague edited it is a surprise, and the trigger to build for that case is one that says so.
     */
    async onContainerChanged(event: ContainerChangeEvent): Promise<void> {
        const triggerId =
            event.change === "created"
                ? "container.created"
                : event.change === "deleted"
                  ? undefined
                  : "container.changed";
        // One person's action is one trigger. A step of a larger action (the move a re-homing restore
        // makes, the links and grants a restore takes back with its subject) is heard through that
        // action's own event, and a reorder among the same siblings is not a change to the container.
        if (!triggerId || event.incidental) {
            return;
        }
        const [container] = await this.deps.db
            .select({ ownerId: containers.ownerId, title: containers.title, type: containers.type })
            .from(containers)
            .where(eq(containers.id, event.containerId))
            .limit(1);
        if (!container?.ownerId) {
            return;
        }
        // A workflow's own document settling is a change to the workflow container. Firing on it
        // would let a graph that watches "any container changed" retrigger itself every time it ran.
        if (container.type === "workflow") {
            return;
        }
        await this.deliver({
            triggerId,
            userId: container.ownerId,
            containerId: event.containerId,
            payload: {
                title: container.title,
                type: container.type,
                change: event.change
            }
        }).catch((error: unknown) => {
            this.deps.log.error({ err: error }, "a container trigger could not be delivered");
            return 0;
        });
    }

    /** One workflow's run ended, so `workflow.finished` fires and the next graph in the chain starts. */
    async onWorkflowFinished(event: {
        runId: string;
        workflowId: string;
        userId: string;
        state: string;
    }): Promise<void> {
        await this.deliver({
            triggerId: "workflow.finished",
            userId: event.userId,
            containerId: event.workflowId,
            payload: { state: event.state, runId: event.runId, workflowId: event.workflowId },
            // One delivery per run, whatever else happens. Without it a chain that somehow re-finished
            // the same run would start the next graph twice.
            dedupeKey: `run-${event.runId}`
        }).catch((error: unknown) => {
            this.deps.log.error({ err: error }, "a workflow chain could not be delivered");
            return 0;
        });
    }

    /**
     * The assistant stopped in a chat to ask somebody, so `agent.approvalRequested` fires (ADR 0235).
     *
     * Addressed to the person the question is put to and to nobody else, which in a shared chat is
     * what keeps a colleague's workflow from hearing your questions. The chat is the container, so
     * the enabler's `view` on it is checked like any other, and the approval's id is the delivery key:
     * one question, one run per workflow. A workflow's own `ask` has no chat and fires nothing here —
     * it is a question somebody drew, already shown in the shell's dialog.
     */
    async onApprovalRequested(approval: ApprovalRow): Promise<void> {
        if (!approval.chatId) {
            return;
        }
        const [chat] = await this.deps.db
            .select({ title: containers.title })
            .from(containers)
            .where(eq(containers.id, approval.chatId))
            .limit(1);
        await this.deliver({
            triggerId: "agent.approvalRequested",
            userId: approval.userId,
            containerId: approval.chatId,
            payload: {
                title: chat?.title ?? "",
                question: approval.question,
                tool: approval.tool,
                risk: approval.risk
            },
            dedupeKey: `approval-${approval.id}`
        }).catch((error: unknown) => {
            this.deps.log.error({ err: error }, "an approval trigger could not be delivered");
            return 0;
        });
    }

    // --- the periodic sweep -----------------------------------------------------------------------

    /**
     * Everything that happens on a timer: due schedules, expired parks, forgotten delivery keys.
     *
     * One job rather than three, because all three want the same cadence and a queue with three
     * repeating jobs in it is three things to notice have stopped.
     */
    async tick(): Promise<{ fired: number; swept: number }> {
        const fired = await this.fireDue();
        const swept = await this.deps.runner.sweep();
        await this.deps.db
            .delete(workflowTriggerDeliveries)
            .where(lt(workflowTriggerDeliveries.createdAt, new Date(Date.now() - dedupeWindowMs)));

        return { fired, swept };
    }

    /**
     * Starts every schedule that is due and moves each one's next time on; resolves to how many runs
     * started. The schedule half of {@link tick}, which fires them all. `workflowIds` narrows it to
     * those workflows — for a test, which runs against a database other people's schedules live in
     * and must not fire theirs (an empty list fires nothing).
     */
    async fireDue(workflowIds?: readonly string[]): Promise<number> {
        if (workflowIds?.length === 0) {
            return 0;
        }
        const now = new Date();
        const due = await this.deps.db
            .select()
            .from(workflowTriggers)
            .where(
                and(
                    eq(workflowTriggers.triggerId, "schedule"),
                    isNotNull(workflowTriggers.dueAt),
                    lte(workflowTriggers.dueAt, now),
                    workflowIds ? inArray(workflowTriggers.workflowId, [...workflowIds]) : undefined
                )
            );

        const live = await this.liveWorkflows(due.map((subscription) => subscription.workflowId));
        let fired = 0;
        for (const subscription of due) {
            // The next time is written **before** the run starts. A schedule whose graph throws must
            // still be due an hour later rather than retrying in a loop for the rest of the day.
            await this.deps.db
                .update(workflowTriggers)
                .set({ dueAt: nextDue(subscription.config, now), updatedAt: now })
                .where(
                    and(
                        eq(workflowTriggers.workflowId, subscription.workflowId),
                        eq(workflowTriggers.nodeId, subscription.nodeId)
                    )
                );
            // Moved on all the same, so a workflow taken back out of the trash is not owed a backlog.
            if (!live.has(subscription.workflowId) || !(await this.actsAsEnabler(subscription))) {
                continue;
            }
            try {
                await this.deps.runner.start(scheduledStart(subscription, now));
                fired += 1;
            } catch (error) {
                this.deps.log.error(
                    { err: error, workflow: subscription.workflowId },
                    "a scheduled workflow could not be started"
                );
            }
        }
        return fired;
    }

    /** Whether this trigger is one a plugin service may claim. See {@link TriggerDefinition.external}. */
    async isExternal(triggerId: string): Promise<TriggerDefinition | undefined> {
        const definition = (await allTriggers(this.deps.plugins)).find((candidate) => candidate.id === triggerId);
        return definition?.external ? definition : undefined;
    }
}

/** What {@link WorkflowSubscriptions.onApprovalRequested} reads of an `agent_approval` row. */
type ApprovalRow = Pick<AgentApprovalRow, "id" | "userId" | "chatId" | "tool" | "risk" | "question">;

/** One `workflow_trigger` row as written: a trigger node of a live, enabled workflow. */
interface SubscriptionRow {
    workflowId: string;
    nodeId: string;
    triggerId: string;
    userId: string;
    config: Record<string, unknown>;
}

/** One `workflow_trigger` row as read. */
type Subscription = typeof workflowTriggers.$inferSelect;

/**
 * Replaces a workflow's `workflow_trigger` rows with `rows`, inside one transaction: the rows it no
 * longer has deleted, the rest upserted, a schedule keeping its due time unless its trigger or
 * configuration changed.
 */
async function writeSubscriptions(
    tx: Transaction,
    workflowId: string,
    rows: SubscriptionRow[],
    now: Date
): Promise<void> {
    // What is already there, read **before** anything is written: a schedule keeps the time
    // it was already due at unless its configuration changed, and comparing after the upsert
    // would be comparing a row with itself. Getting that wrong means a graph somebody is
    // editing pushes its own next run away with every keystroke, and never fires.
    const existing = new Map(
        (
            await tx
                .select({
                    nodeId: workflowTriggers.nodeId,
                    triggerId: workflowTriggers.triggerId,
                    config: workflowTriggers.config,
                    dueAt: workflowTriggers.dueAt
                })
                .from(workflowTriggers)
                .where(eq(workflowTriggers.workflowId, workflowId))
        ).map((row) => [row.nodeId, row])
    );

    // Everything this workflow used to subscribe to and no longer does. `notInArray` with an
    // empty list is a SQL error, so the "no triggers at all" case deletes the lot instead —
    // which is the same statement with the filter removed.
    const keep = rows.map((row) => row.nodeId);
    await tx
        .delete(workflowTriggers)
        .where(
            keep.length > 0
                ? and(eq(workflowTriggers.workflowId, workflowId), notInArray(workflowTriggers.nodeId, keep))
                : eq(workflowTriggers.workflowId, workflowId)
        );

    for (const row of rows) {
        const before = existing.get(row.nodeId);
        const unchanged =
            before !== undefined &&
            before.triggerId === row.triggerId &&
            before.dueAt !== null &&
            sameConfig(before.config, row.config);
        const dueAt = row.triggerId !== "schedule" ? null : unchanged ? before.dueAt : nextDue(row.config, now);
        await tx
            .insert(workflowTriggers)
            .values({ ...row, dueAt })
            .onConflictDoUpdate({
                target: [workflowTriggers.workflowId, workflowTriggers.nodeId],
                set: {
                    triggerId: row.triggerId,
                    userId: row.userId,
                    config: row.config,
                    dueAt,
                    updatedAt: now
                }
            });
    }
}

/** The run a delivered occurrence starts for one matching subscription. */
function deliveredStart(
    subscription: Subscription,
    request: DeliveryRequest,
    definition: TriggerDefinition | undefined
): StartOptions {
    return {
        workflowId: subscription.workflowId,
        userId: subscription.userId,
        trigger: {
            id: request.triggerId,
            label: definition?.label ?? request.triggerId,
            nodeId: subscription.nodeId,
            payload: {
                ...request.payload,
                ...(request.containerId ? { container: request.containerId } : {})
            }
        }
    };
}

/** The run a due schedule starts, stamped with the sweep's time. */
function scheduledStart(subscription: Subscription, now: Date): StartOptions {
    return {
        workflowId: subscription.workflowId,
        userId: subscription.userId,
        trigger: {
            id: "schedule",
            label: "On a schedule",
            nodeId: subscription.nodeId,
            payload: {
                time: now.toISOString(),
                ...(typeof subscription.config.container === "string"
                    ? { container: subscription.config.container }
                    : {})
            }
        }
    };
}

function configOf(config: Record<string, unknown>): Record<string, unknown> {
    const value = config.config;
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

function sameConfig(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * When a schedule next comes round.
 *
 * Local time, for the same reason `format` is (see `expressions.ts`): "every day at nine" means nine
 * where the person is, and an instance in UTC firing at ten in the morning German time is a bug
 * somebody would have to read the source to understand.
 */
export function nextDue(config: Record<string, unknown>, from: Date): Date {
    const every = typeof config.every === "string" ? config.every : "day";
    if (every === "hour") {
        const next = new Date(from);
        next.setMinutes(0, 0, 0);
        next.setHours(next.getHours() + 1);
        return next;
    }

    const at = typeof config.at === "string" ? config.at : "09:00";
    const [hourText, minuteText] = at.split(":");
    const hour = Math.min(23, Math.max(0, Number(hourText ?? 9) || 0));
    const minute = Math.min(59, Math.max(0, Number(minuteText ?? 0) || 0));

    const next = new Date(from);
    next.setHours(hour, minute, 0, 0);
    if (next <= from) {
        next.setDate(next.getDate() + 1);
    }

    if (every === "week") {
        const days = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
        const wanted = days.indexOf(typeof config.weekday === "string" ? config.weekday : "mon");
        if (wanted >= 0) {
            while (next.getDay() !== wanted) {
                next.setDate(next.getDate() + 1);
            }
        }
    }
    return next;
}
