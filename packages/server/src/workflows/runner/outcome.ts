/**
 * What one node of a run is handed and what it comes to. A module of its own because the runner, the
 * plain node kinds and the model steps all read and produce these, and none of them owns them.
 */

import type { NodeContext } from "@note/container-model";
import type { Risk, WorkflowNodeState } from "@note/protocol";
import type { OperationContext, OperationRegistry } from "../../agent/operations/index.js";
import type { workflowRuns } from "../../db/schema.js";

/** What one node produced, and how it went. */
export interface NodeOutcome {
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
 * What an operate or agent node reads from its run: the run row, what is installed, and the owner's
 * operation context.
 */
export interface StepContext {
    run: typeof workflowRuns.$inferSelect;
    ctx: { node: NodeContext; registry: OperationRegistry };
    operationContext: OperationContext;
}
