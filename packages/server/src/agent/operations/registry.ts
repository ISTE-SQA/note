import { containerNames } from "@note/container-model";
import { escalate, type Risk, type UpstreamHit } from "@note/protocol";
import type { AclService } from "../../containers/acl.js";
import type { ContentWriter } from "../../containers/content.js";
import type { DocumentProjection } from "../../containers/projection.js";
import type { ContainerTypeRegistry } from "../../containers/registry.js";
import type { ContainerService } from "../../containers/service.js";
import type { CrdtService } from "../../crdt/service.js";
import type { Database } from "../../db/index.js";
import type { PluginRegistry } from "../../plugins/registry.js";
import type { SearchService } from "../../search/service.js";
import type { WorkflowAuthor } from "../../workflows/authoring.js";

/**
 * The operation registry (ADR 0035, ADR 0037 item 1).
 *
 * An operation is one thing the platform can be asked to do, declared once and reachable from more
 * than one place: the agent binds its tools to it today, and a workflow node names one of these in
 * ADR 0037. That is the whole reason it is a registry rather than the array of closures it used to
 * be — "the agent may never send a mail" has to be one sentence with one implementation, not a rule
 * restated per front end.
 *
 * Three things a plain closure did not carry, and each is here because something needs it:
 *
 *  - **`risk`**, so the gate is a property of the operation rather than a list somewhere else that
 *    has to be kept in step with it (ADR 0035).
 *  - **`classify`**, because the class of a call is sometimes a fact about its arguments rather than
 *    about its name: moving a container the agent made this turn is ordinary, moving one somebody
 *    else made is not. It may only ever *raise* — see {@link OperationRegistry.riskOf}.
 *  - **`result`**, a JSON Schema for the machine-readable half of the outcome. The agent needs only
 *    prose, because a model reads prose; a workflow edge needs a shape. Declaring it now costs one
 *    field per operation and cannot be retrofitted once plugins depend on the wire (ADR 0037 item 2).
 */

/** Everything the operations need to reach. One object, so adding an operation adds no plumbing. */
export interface OperationDeps {
    db: Database;
    acl: AclService;
    containers: ContainerService;
    types: ContainerTypeRegistry;
    projection: DocumentProjection;
    crdt: CrdtService;
    search: SearchService;
    content: ContentWriter;
    plugins: PluginRegistry;
    text: TextProjector;
    /** What the assistant has been told to remember about this person (ADR 0050). */
    memory: MemoryWriter;
    /** Building a workflow out of a description of one (ADR 0057). */
    workflows: WorkflowAuthor;
    /** Asking a mirror what it has not fetched (ADR 0062). */
    upstream: UpstreamAsker;
}

/**
 * The memory document, as the operations see it. The implementation is `agent/memory.ts`; this is the
 * one method they need, and it keeps the dependency one-way — the same shape `TextProjector` has.
 */
interface MemoryWriter {
    remember(userId: string, line: string): Promise<{ containerId: string; created: boolean }>;
}

/**
 * The upstream doors (ADR 0062), as the operations see them. The implementation lives in
 * `containers/upstream.ts`; these are the two methods they need, and the shape keeps the dependency
 * one-way — an operation knows how to ask a mirror about its own system, and nothing about IMAP.
 */
interface UpstreamAsker {
    search(
        userId: string,
        containerId: string,
        query: { q: string; limit: number }
    ): Promise<{ hits: UpstreamHit[]; truncated: boolean }>;
    mirror(
        userId: string,
        containerId: string,
        request: { locator: unknown; upstreamId?: string }
    ): Promise<{ containerId: string }>;
}

/**
 * The projection door (ADR 0036), as the operations see it. The implementation lives in
 * `containers/text.ts`; this is the one method they need and keeps the dependency one-way.
 */
export interface TextProjector {
    project(userId: string, containerId: string): Promise<{ text: string; source: string; truncated: boolean }>;
}

/**
 * What one call knows about the turn it belongs to.
 *
 * Two of these fields exist only to answer "is *this* call the ordinary case", which is what
 * {@link Operation.classify} decides:
 *
 *  - **`own`** is what the agent has created in this conversation. Tidying its own output is `write`;
 *    rearranging a tree somebody else built is `confirm`, because it is hard to notice and hard to
 *    undo.
 *  - **`pulls`** is ADR 0035's budget. A bound that can be asked for repeatedly is not a bound, so a
 *    turn gets eight calls into a plugin's service and the ninth asks — otherwise `history` in a loop
 *    is `fetchAll` spelled slowly.
 */
export interface OperationContext {
    userId: string;
    /** Containers the agent created in this conversation, by id. Mutated by the create operations. */
    own: Set<string>;
    pulls: PullBudget;
}

/** ADR 0035's per-turn allowance for calls that leave this process. */
export class PullBudget {
    private taken = 0;

    constructor(readonly limit: number) {}

    get spent(): number {
        return this.taken;
    }

    get exhausted(): boolean {
        return this.taken >= this.limit;
    }

    spend(): void {
        this.taken += 1;
    }
}

/**
 * One call's outcome, in two registers.
 *
 * `summary` and `detail` are prose: the collapsed row of the transcript and what the model reads.
 * `value` is the same answer as data, for a caller that is not a language model. Nothing reads
 * `value` yet — ADR 0037's runner is what will — and it is populated anyway, because the alternative
 * is discovering later that every operation has to be revisited.
 */
export interface OperationResult {
    summary: string;
    detail: string;
    value?: unknown;
}

export interface Operation {
    /** The name the model calls it by, and the name a workflow node will hold. */
    name: string;
    /**
     * What a **person** calls it, for the workflow picker (ADR 0037).
     *
     * {@link name} is written for a language model — snake_case, verb first, unambiguous against a
     * hundred sibling tools — and that is right for a tool list and wrong for a menu somebody reads.
     * The picker showed `name` verbatim, so the largest section in it was fifteen rows of
     * `search_containers`, `list_children`, `container_info`, `invoke_capability`: identifiers, sorted
     * by nothing a reader can see, in a list whose whole job is to be scanned.
     *
     * Optional because a plugin's verb (`mail.send`) is derived acceptably by
     * {@link import("../../workflows/catalogue.js")} and a platform operation is not — and because a
     * label that must be written is a label that will be missing from the next operation somebody
     * adds. The derivation is the floor, not the ceiling.
     */
    label?: string;
    description: string;
    /** JSON Schema for the argument object. Handed to the provider as the tool's parameters. */
    args: Record<string, unknown>;
    /** JSON Schema for {@link OperationResult.value}, when the operation produces one. */
    result?: Record<string, unknown>;
    /** The class this operation is in when nothing about the call says otherwise (ADR 0035). */
    risk: Risk;
    /**
     * **Nothing of the owner's is read or written**, so there is no container this call could be
     * confined to (ADR 0057).
     *
     * Read by `workflows/scope.ts` and by nothing else. Its rule for a confined agent step is that an
     * operation with no container-valued argument is dropped, because there would be nothing to check
     * — which is right for `remember`, whose document sits outside the tree, and wrong for the two
     * operations that answer about the *instance* rather than about anybody's things: what steps
     * exist, and how to use them. A confined step is the one with nobody watching it, so it is the
     * one that most needs to be able to look something up.
     *
     * Not a way to widen anything. It says nothing about the class, and an operation that touches a
     * container must never carry it.
     */
    platformOnly?: boolean;
    /**
     * This call **makes** a container, and adds it to {@link OperationContext.own} (ADR 0035).
     *
     * Read by two things that have to agree. The gate treats a person's yes to one of these as a yes
     * to what goes inside the thing they approved — that is the whole of ADR 0035 — and the approval
     * itself says so in the question, because a consent that widens silently is not one.
     *
     * Declared rather than derived from "does it call `own.add`", so the sentence a person reads and
     * the rule the gate applies come from the same line.
     */
    creates?: boolean;
    /**
     * A call of this goes to a **plugin's service**, which may act on the system outside this one
     * that the plugin connects to — a RocketChat server, a mail server, a wiki. Its `confirm` then
     * means it leans on that system: a slash command run on the chat server (ADR 0231), a whole
     * history fetched, the turn's pull budget spent.
     *
     * Read by a workflow's `operate` node, which runs `confirm` with nobody asked and therefore
     * refuses one of these at `confirm` (security review 2026-12-14 M15). The platform's own
     * `confirm` operations — a delete, a move — stay runnable there; they touch nothing outside.
     */
    reachesOut?: boolean;
    /**
     * A call of this **sends text the caller chose** to the system behind a mirror — a search query
     * to a wiki or a chat server somebody else may operate. In a chat that text is the model's, and a
     * model can be talked into putting anything in it, so the chat's gate raises such a call to
     * `confirm` (security review 2026-12-14 M14, `runtime/reach.ts`).
     */
    sendsText?: boolean;
    /**
     * The container arguments this call only **reads** — the original of a copy, the target of a
     * link. The chat's gate asks before a `write` lands somewhere other people read
     * (`runtime/reach.ts`), and these are not where it lands. Every other container argument is.
     */
    readsFrom?: readonly string[];
    /**
     * The class of *this* call. Returning something lower than {@link risk} has no effect — the
     * registry clamps it — so an operation cannot talk itself into being safer than it declared.
     */
    classify?(ctx: OperationContext, args: Record<string, unknown>): Promise<Risk> | Risk;
    /**
     * One sentence naming what is about to happen, for the approval dialog. "Delete “Q3 notes” and
     * the 12 containers under it" is a question somebody can answer; "run delete_container" is not.
     */
    describe?(ctx: OperationContext, args: Record<string, unknown>): Promise<string> | string;
    run(ctx: OperationContext, args: Record<string, unknown>): Promise<OperationResult>;
}

/**
 * The argument names of an operation that hold a container id.
 *
 * By name rather than by JSON Schema type, because a container id is a string in every schema in the
 * product — `container-model`'s `containerNames` is the closed list, and it is shared so that the
 * canvas draws a container port exactly where the gates check a container id.
 *
 * Two of those gates now: a confined workflow step (ADR 0037) and the agent's own "is this call
 * inside what the person already approved" (ADR 0035).
 */
export function containerArgsOf(operation: Operation): string[] {
    const properties = (operation.args?.properties ?? {}) as Record<string, unknown>;
    return Object.keys(properties).filter((name) => containerNames.has(name));
}

/** The operations of one turn, by name, with the rule that a call's class can only be raised. */
export class OperationRegistry {
    private readonly byName: Map<string, Operation>;

    constructor(operations: readonly Operation[]) {
        this.byName = new Map(operations.map((operation) => [operation.name, operation]));
    }

    /**
     * Everything that may be offered to a caller. `never` operations are filtered out here rather
     * than refused later, because ADR 0035's word for them is "not offered": a model that is shown a
     * tool and told no is a model that will try again with different words.
     */
    offered(): Operation[] {
        return [...this.byName.values()].filter((operation) => operation.risk !== "never");
    }

    /**
     * Looked up including the `never` ones. A name the caller should not have is still a name it can
     * produce, and the gate's refusal is a better answer than "no such operation" — which reads as a
     * spelling mistake and invites another guess.
     */
    get(name: string): Operation | undefined {
        return this.byName.get(name);
    }

    /** The declared class, raised by whatever this call turns out to be. Never lowered. */
    async riskOf(operation: Operation, ctx: OperationContext, args: Record<string, unknown>): Promise<Risk> {
        const classified = await operation.classify?.(ctx, args);
        return classified ? escalate(operation.risk, classified) : operation.risk;
    }
}
