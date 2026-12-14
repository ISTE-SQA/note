import { setEnabled } from "@note/container-model";
import { permissionAtLeast } from "@note/protocol";
import { eq } from "drizzle-orm";
import type { LoroDoc } from "loro-crdt";
import type { AclService } from "../containers/acl.js";
import type { CrdtService } from "../crdt/service.js";
import type { WatchedChange, WriteWatch } from "../crdt/watch.js";
import type { Database } from "../db/index.js";
import { containers, users, workflowEnablers } from "../db/schema.js";

/**
 * Who turned each workflow on — the person its triggered runs act as (ADR 0112, security review
 * 2026-12-14 H5).
 *
 * ### Recorded at the write, from the writer
 *
 * A settle sees the graph and not who wrote it, so the enabler is taken at the one moment that knows:
 * the write that flips `enabled`. {@link watch} is registered with `CrdtService.watchWrites`, which
 * reads `enabled` before and after every content write inside the document's lock. A flip to `true`
 * under a **person's** update — the sync socket's signed-in user, who has passed `edit` on the
 * workflow to send it — records that person. Every other flip deletes the row: turning it off, by
 * anyone, and turning it on by a write that is not a person's (the server's own mutation, a plugin
 * service's `PUT …/crdt`, a copy's import, a create's first content). So nothing but a person can
 * make a workflow run, and only as themselves.
 *
 * ### Checked again when it would run
 *
 * {@link active} is the enabler only while they may still do it: their account is not disabled
 * (security review L8) and they still hold `edit` on the workflow. Subscriptions are derived with it,
 * and delivery asks it again before each run, because a revoke or a disabled account changes no graph.
 */
export class WorkflowEnablers {
    /** The `enabled` watch, for `CrdtService.watchWrites`. */
    readonly watch: WriteWatch = {
        kind: "content",
        read: enabledIn,
        changed: (change) => this.changed(change)
    };

    constructor(private readonly deps: { db: Database; acl: AclService }) {}

    /** The recorded enabler of a workflow, whether or not they may still run it. */
    async of(workflowId: string): Promise<string | undefined> {
        const [row] = await this.deps.db
            .select({ userId: workflowEnablers.userId })
            .from(workflowEnablers)
            .where(eq(workflowEnablers.workflowId, workflowId))
            .limit(1);
        return row?.userId;
    }

    /**
     * The enabler a triggered run may act as now: recorded, not disabled, and still holding `edit` on
     * the workflow. Undefined otherwise, and then the workflow runs on no trigger.
     */
    async active(workflowId: string): Promise<string | undefined> {
        const userId = await this.of(workflowId);
        return userId && (await this.mayRun(userId, workflowId)) ? userId : undefined;
    }

    /** Whether `userId` may still be the one a triggered run of this workflow acts as. */
    async mayRun(userId: string, workflowId: string): Promise<boolean> {
        const [user] = await this.deps.db
            .select({ disabledAt: users.disabledAt })
            .from(users)
            .where(eq(users.id, userId))
            .limit(1);
        if (!user || user.disabledAt) {
            return false;
        }
        return permissionAtLeast(await this.deps.acl.resolve(userId, workflowId), "edit");
    }

    /**
     * Records `userId` as the workflow's enabler. Only for a person's own act of turning it on — the
     * write watch, and a test standing in for the socket.
     */
    async record(workflowId: string, userId: string): Promise<void> {
        await this.deps.db
            .insert(workflowEnablers)
            .values({ workflowId, userId })
            .onConflictDoUpdate({
                target: workflowEnablers.workflowId,
                set: { userId, enabledAt: new Date() }
            });
    }

    /** Forgets who turned the workflow on: it is off, or it was turned on by no person. */
    async clear(workflowId: string): Promise<void> {
        await this.deps.db.delete(workflowEnablers).where(eq(workflowEnablers.workflowId, workflowId));
    }

    /** One flip of `enabled` (see the class comment). Any content document's, so the type is asked here. */
    private async changed(change: WatchedChange): Promise<void> {
        if (change.after === true && change.writer && (await this.isWorkflow(change.containerId))) {
            await this.record(change.containerId, change.writer);
            return;
        }
        // Not a workflow has no row, so the delete is a no-op for it and needs no lookup.
        await this.clear(change.containerId);
    }

    private async isWorkflow(containerId: string): Promise<boolean> {
        const [row] = await this.deps.db
            .select({ type: containers.type })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        return row?.type === "workflow";
    }
}

/**
 * A workflow document's `enabled`, read as `readGraph` reads it (`workflow-document.ts`: `meta` →
 * `enabled`) without reading the rest of the graph, because this runs twice on every content write
 * of every type. Another layout answers `false` unless it has the same key, and `changed` asks the
 * container's type before it records anybody.
 *
 * By path, and never `doc.getMap("meta")`: asking for a root container registers it, and an empty
 * `meta` map then appears in that document's JSON and in every snapshot exported from it — every
 * document in the instance would have grown one (measured on loro-crdt 1.x). `getByPath` registers
 * nothing and costs microseconds on a 20,000-key document.
 */
function enabledIn(doc: LoroDoc): boolean {
    return doc.getByPath("meta/enabled") === true;
}

/**
 * Switches a just-copied workflow off (security review 2026-12-14 M12). For the copy hook, after the
 * source's documents are imported; anything that is not a workflow, or a workflow already off, is
 * left untouched.
 *
 * A copy imported the source's whole document, `enabled` included, so duplicating somebody's enabled
 * workflow made a live one with no sign of it. No enabler is recorded for the copy either way — the
 * import is not a person's write — so it would run on nothing; this makes the graph say so, and a
 * copy is off until a person turns it on, which records them.
 */
export async function switchOffCopy(db: Database, crdt: CrdtService, containerId: string): Promise<void> {
    const [row] = await db
        .select({ type: containers.type })
        .from(containers)
        .where(eq(containers.id, containerId))
        .limit(1);
    if (row?.type !== "workflow") {
        return;
    }
    await crdt.mutate(containerId, "content", (doc) => {
        if (enabledIn(doc)) {
            setEnabled(doc, false);
        }
    });
}
