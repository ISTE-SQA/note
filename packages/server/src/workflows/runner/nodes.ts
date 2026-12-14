/**
 * The node kinds that run without a model: trigger, container, read, operate, branch, transform, ask
 * and notify. A module of its own because each is one step's whole behaviour — inputs in, outcome
 * out — and none of them touches the walk or the run row.
 */

import { evaluate, ExpressionError, truthy, type PlannedNode } from "@note/container-model";
import { labelColors, type LabelColor, type Risk } from "@note/protocol";
import { uuidv7 } from "uuidv7";
import type { Operation, OperationDeps } from "../../agent/operations/index.js";
import { absentIfNotFound } from "../../http/errors.js";
import type { workflowRuns } from "../../db/schema.js";
import type { NotificationService } from "../../shell/notifications.js";
import type { NodeOutcome, StepContext } from "./outcome.js";

/**
 * A trigger node: this run's payload on its output ports, or skipped when the run entered by another
 * trigger.
 */
export function runTrigger(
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
export async function runContainer(operations: OperationDeps, node: PlannedNode, userId: string): Promise<NodeOutcome> {
    const containerId = String(node.node.config.container ?? "");
    if (!containerId) {
        return { state: "error", summary: "no container", outputs: {}, error: "This node names no container." };
    }
    // Only absence is "gone"; any other failure reaches `runNode`'s catch and fails the step with its message.
    const container = await operations.containers.get(userId, containerId).catch(absentIfNotFound);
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

/** A read node: the projected text, title and type of the container on its input. */
export async function runRead(
    operations: OperationDeps,
    node: PlannedNode,
    inputs: Record<string, unknown>,
    userId: string
): Promise<NodeOutcome> {
    const containerId = String(inputs.container ?? "");
    if (!containerId) {
        return { state: "error", summary: "nothing to read", outputs: {}, error: "No container was given." };
    }
    // The projection door (ADR 0036) — the same text search indexes and the agent reads, so a
    // workflow can never disagree with either about what a container says.
    const projected = await operations.text.project(userId, containerId);
    const container = await operations.containers.get(userId, containerId);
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
 * of a call can be a fact about its arguments — and so is a `confirm` that reaches outside this
 * system (see {@link refusal}): the canvas decided to call the operation, not to lean on somebody
 * else's server with whatever arguments arrive.
 *
 * The `agent` node is not this case and keeps the strict rule: nobody wrote down in advance what
 * it would call, so `scope.ts` refuses `confirm` rather than asking (ADR 0037).
 */
export async function runOperate(
    node: PlannedNode,
    inputs: Record<string, unknown>,
    context: StepContext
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
    const refused = refusal(operation, risk);
    if (refused) {
        return { state: "error", summary: "not permitted", outputs: {}, operation: name, risk, error: refused };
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

/**
 * Why an `operate` node may not make this call at this class, or undefined when it may.
 *
 * `never` is refused for every operation. `confirm` is refused for one that {@link Operation.reachesOut}
 * — a plugin's capability or action, a search of the system behind a mirror — because there the class
 * means "this leans on a system outside this one", and an operate node runs `confirm` with nobody
 * asked: a workflow ran a RocketChat app's slash command, unasked, as whoever it ran as (security
 * review 2026-12-14 M15), and a pull budget spent past its eighth call was escalated and run anyway
 * (L21). The platform's own `confirm` — "delete the drafts older than a week" — still runs.
 */
function refusal(operation: Operation, risk: Risk): string | undefined {
    if (risk === "never") {
        return `${operation.name} is not something a workflow may do. It reaches outside this system, or a person has to be the one who did it.`;
    }
    if (risk === "confirm" && operation.reachesOut) {
        return (
            `${operation.name} reaches a system outside this one in a way a person has to approve, and a ` +
            "workflow asks nobody. Ask the assistant in a chat instead."
        );
    }
    return undefined;
}

/**
 * A branch node: its condition evaluated against the inputs, and `value` on exactly one of `then` and
 * `else`.
 */
export function runBranch(node: PlannedNode, inputs: Record<string, unknown>): NodeOutcome {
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

/** A transform node: its expression evaluated against the inputs, on `value`. */
export function runTransform(node: PlannedNode, inputs: Record<string, unknown>): NodeOutcome {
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
export function runAsk(node: PlannedNode, inputs: Record<string, unknown>, answered: boolean | undefined): NodeOutcome {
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

/** A notify node: one notification to the run's owner, sent as this workflow. */
export async function runNotify(
    notifications: NotificationService,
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
    await notifications.emit({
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
