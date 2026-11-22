import type { Risk, WorkflowAgentAuthority, WorkflowAgentReach } from "@note/protocol";
import { containerArgsOf } from "../agent/operations/index.js";
import type { Operation, OperationContext, OperationDeps, OperationRegistry } from "../agent/operations/index.js";

/**
 * Re-exported because this is where the rule that uses it is explained, and where the tests that
 * cover it live. The function itself belongs beside {@link Operation}: it is a fact about an
 * operation's declared arguments, and since ADR 0035 the agent's own gate reads it too.
 */
export { containerArgsOf };

/**
 * The bound an `agent` node runs inside (ADR 0037).
 *
 * ### Why this is a filter and not a rule in the prompt
 *
 * The node's whole point is that nobody wrote down in advance which operations it would call. A
 * system prompt saying "only touch things under this folder" is a *request*, and a request is not a
 * permission model: it is followed by a cooperative model and ignored by a confused one, and the
 * difference is invisible until something has already been written somewhere it should not have been.
 *
 * So the bound is enforced twice over, in the two places that can actually enforce it:
 *
 *  1. **The tool list is cut down** before the model ever sees it ({@link scopedRegistry}). An
 *     operation the model is not offered is one it cannot ask for — the same reasoning ADR 0035 gives
 *     for `never` operations being absent rather than refused.
 *  2. **Every call is checked** against the arguments it was made with ({@link ScopeCheck}). The list
 *     is what the model can see; this is what it can do, and the second is what matters when a model
 *     produces a call it was never offered.
 *
 * ### How "inside this container" is decided
 *
 * By the arguments that name a container, and `container-model`'s `containerNames` is that list —
 * the same closed set the editor uses to type a port as `container`, so there is exactly one place
 * where "this string is a container id" is decided and the canvas and the gate cannot disagree about
 * it.
 *
 * Two rules follow, and the second is the one that was got wrong first:
 *
 *  1. **An operation with no container-valued argument is not offered to a confined node at all.**
 *     `remember` writes to a document that lives outside the tree entirely; there is no argument that
 *     would confine it, so there is no check that would make it safe. The exception is an operation
 *     that touches nothing of the owner's — `Operation.platformOnly`, added by ADR 0057 — where there
 *     is nothing for a confinement to be about.
 *  2. **Every container argument an operation declares must be supplied, and inside.** Not "inside if
 *     supplied" — `search_containers` declares `container` as an *optional* filter, so a call that
 *     leaves it out ranges over everything the owner can read. Treating absence as nothing to check
 *     is what let a confined step search the whole tree the first time one ran.
 */

/** What a graph declared. `reach: "container"` requires a container; the planner refuses otherwise. */
export interface AgentScope {
    authority: WorkflowAgentAuthority;
    reach: WorkflowAgentReach;
    /** The root of the subtree, when the reach is confined. */
    containerId?: string | undefined;
}

/** Why a call was refused, in a sentence the model is given back so that it can try something else. */
export type ScopeRefusal = string;

export interface ScopeCheck {
    /** `undefined` when the call may proceed. */
    (operation: Operation, args: Record<string, unknown>): Promise<ScopeRefusal | undefined>;
}

/**
 * The operations an agent node may be offered, given what its graph declared.
 *
 * Two cuts, and neither is a judgement call:
 *
 *  - **By class.** A `read` node is offered `read` operations only. A `write` node is offered `read`
 *    and `write` — and never `confirm`, which is the class that stops to ask a person. An agent node
 *    runs with nobody watching, so there is no one to ask; ADR 0035's word for that class is exactly
 *    what the node's `write` authority means it will not do.
 *  - **By confinability.** Under `reach: "container"`, an operation with no container-valued argument
 *    cannot be confined and is dropped. See the header.
 *
 * `never` is already gone: this filters what `registry.offered()` returns, which excludes it.
 */
export function scopedOperations(registry: OperationRegistry, scope: AgentScope): Operation[] {
    return registry.offered().filter((operation) => {
        if (operation.risk === "confirm" || operation.risk === "never") {
            return false;
        }
        if (scope.authority === "read" && operation.risk !== "read") {
            return false;
        }
        if (scope.reach === "container" && !confinable(operation)) {
            return false;
        }
        return true;
    });
}

/**
 * Whether a confined step may be offered this operation at all.
 *
 * An operation with a container-valued argument can be confined by checking it. One without cannot —
 * unless it touches nothing of the owner's, in which case there is nothing for a confinement to be
 * about: `read_skill` answers with a page of instructions that is the same page for everybody, and
 * `list_workflow_steps` answers with what is installed on this instance. Refusing those was the rule
 * doing something it was never for; a confined step is the one running with nobody watching, and it
 * is the one that most needs to be able to look up how something is done.
 *
 * The declaration is the operation's own (`Operation.platformOnly`) rather than a list of names kept
 * here, so an operation that stops being harmless stops being exempt in the same diff.
 */
function confinable(operation: Operation): boolean {
    return operation.platformOnly === true || containerArgsOf(operation).length > 0;
}

/**
 * The per-call check.
 *
 * Built as a closure over a small cache because a task of any size asks about the same handful of
 * containers repeatedly — walking from a message up to the folder it is in, ten times, is ten
 * identical climbs — and each climb is a query per level.
 *
 * Three things it refuses, in the order they are cheapest to decide:
 *
 *  1. A class the node does not have. The list was already cut down; this is the same rule applied to
 *     a call that arrived anyway, which is the case the filter cannot cover.
 *  2. A **classified** class the node does not have. `riskOf` is what turns "move a container" into
 *     `confirm` when it is somebody else's — ADR 0035's point that the class of a call is sometimes a
 *     fact about its arguments. A `write` node is stopped here, by the same code that would have
 *     stopped the chat.
 *  3. A container outside the reach.
 */
export function scopeCheck(
    deps: OperationDeps,
    ctx: OperationContext,
    registry: OperationRegistry,
    scope: AgentScope
): ScopeCheck {
    const walk: ContainerWalk = { deps, ctx, inside: new Map<string, boolean>() };

    return async (operation, args) => {
        const declared = declaredClassRefusal(operation, scope);
        if (declared !== undefined) {
            return declared;
        }

        const classified = classifiedRefusal(operation, await registry.riskOf(operation, ctx, args), scope);
        if (classified !== undefined) {
            return classified;
        }

        if (scope.reach !== "container") {
            return undefined;
        }
        const root = scope.containerId;
        if (!root) {
            return "This step is confined to a container and none was given.";
        }
        if (operation.platformOnly) {
            // Nothing of the owner's is reached, so there is nothing to be inside of. See
            // {@link confinable}.
            return undefined;
        }
        const names = containerArgsOf(operation);
        if (names.length === 0) {
            return `${operation.name} cannot be confined to one container, so this step may not use it.`;
        }
        for (const name of names) {
            const value = args[name];
            /*
             * **Absent is refused, not skipped**, and this is the check that actually confines.
             *
             * Skipping an argument that was not supplied looks like the tolerant thing to do and is a
             * hole with a specific shape: `search_containers` declares `container` as an *optional*
             * "restrict to this and everything beneath it" filter, so a call that simply leaves it out
             * ranges over everything the owner can read. A confined step did exactly that the first
             * time one was run — it was offered the search, because the search is confinable, and then
             * did not confine it.
             *
             * So every container argument an operation declares has to be supplied and inside. It
             * makes a confined step slightly harder to satisfy — an operation with a container
             * argument it does not need must be given one anyway — and that is the right direction for
             * the failure to point.
             */
            if (typeof value !== "string" || value.length === 0) {
                return (
                    `${operation.name} needs \`${name}\` set to the container this step works in, or ` +
                    `something under it. This step may not act outside it.`
                );
            }
            if (!(await within(walk, value, root))) {
                return `That container is outside the one this step may work in.`;
            }
        }
        return undefined;
    };
}

/** What {@link within} climbs with: the owner's view of the tree, and what it has already answered. */
interface ContainerWalk {
    deps: OperationDeps;
    ctx: OperationContext;
    /** `root:containerId` → whether the container is the root or under it. */
    inside: Map<string, boolean>;
}

/** The refusal for an operation whose declared class the node does not have; `undefined` when it has it. */
function declaredClassRefusal(operation: Operation, scope: AgentScope): ScopeRefusal | undefined {
    if (operation.risk === "never" || operation.risk === "confirm") {
        return `${operation.name} is not something an agent step may do.`;
    }
    if (scope.authority === "read" && operation.risk !== "read") {
        return `This step may only read. ${operation.name} changes things.`;
    }
    return undefined;
}

/** The refusal for a call whose class, given its arguments (`riskOf`), the node does not have. */
function classifiedRefusal(operation: Operation, classified: Risk, scope: AgentScope): ScopeRefusal | undefined {
    if (classified === "confirm" || classified === "never") {
        return (
            `${operation.name} would need a person to approve it, and nobody is watching a workflow. ` +
            `Do something that does not need approval, or leave it to the owner.`
        );
    }
    if (scope.authority === "read" && classified !== "read") {
        return `This step may only read. That call would change something.`;
    }
    return undefined;
}

/** Whether `containerId` is `root` or under it, as the owner can see the tree; cached per walk. */
async function within(walk: ContainerWalk, containerId: string, root: string): Promise<boolean> {
    const key = `${root}:${containerId}`;
    const known = walk.inside.get(key);
    if (known !== undefined) {
        return known;
    }
    let answer = false;
    let current: string | undefined = containerId;
    // Bounded like `ancestry`: a tree deeper than this is a tree with a cycle in it, and a climb
    // that cannot end is a refusal that never arrives.
    for (let depth = 0; depth < 20 && current; depth += 1) {
        if (current === root) {
            answer = true;
            break;
        }
        try {
            const container = await walk.deps.containers.get(walk.ctx.userId, current);
            current = container.parentId ?? undefined;
        } catch {
            // A container the owner cannot read is not one this node may act on either. Refusing
            // is the same answer the guard would give, arrived at without leaking whether it
            // exists.
            break;
        }
    }
    walk.inside.set(key, answer);
    return answer;
}
