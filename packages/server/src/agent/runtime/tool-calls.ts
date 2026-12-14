/**
 * One tool call of a turn, from the model's request to the result it is given back: the class gate
 * (ADR 0035), the question to a person and the answer to it, the run, and the row on the rail. A
 * module of its own because it is the whole of what a turn does between "the model asked for a tool"
 * and "here is what happened", and the loop only needs the outcome.
 */

import type { AgentMode, ChatStep, Risk } from "@note/protocol";
import { uuidv7 } from "uuidv7";
import { containerArgsOf, type Operation, type OperationContext, type OperationRegistry } from "../operations/index.js";
import { ProviderError, type LlmToolCall } from "../provider.js";
import type { RuntimeDeps, TurnQuestion, TurnSink, TurnState } from "../runtime.js";
import { chatRiskOf } from "./reach.js";

/** Runs a turn's tool calls through the gate; the approvals, the database and the log are all it needs. */
export class ToolCalls {
    constructor(private readonly deps: Pick<RuntimeDeps, "approvals" | "db" | "log">) {}

    /**
     * Runs one tool call and reports it twice: to the UI as a step, and to the model as a result.
     *
     * A failure is a *result*, never an exception. The model asked for something it could not have —
     * a container the user cannot read, an id it invented, markdown into a container whose content is
     * not markdown — and the useful thing to do is tell it so and let it try something else. Only a
     * provider failure ends a turn.
     */
    async callTool(
        registry: OperationRegistry,
        ctx: OperationContext,
        state: TurnState,
        mode: AgentMode,
        call: LlmToolCall,
        emit: TurnSink
    ): Promise<CallOutcome> {
        const steps = state.steps;
        const started = Date.now();
        // A model that produced invalid JSON gets an empty argument object and, a moment later, the
        // operation's own complaint about what is missing — which it can act on. Refusing the call
        // here would end the turn over a typo.
        const args = parseArguments(call.arguments);

        const running = runningStep(call.id, call.name, args);
        emit({ kind: "tool", step: running });

        const finish = (step: ChatStep): CallOutcome => settleStep(steps, call.id, step, emit);

        const operation = registry.get(call.name);
        if (!operation) {
            return finish({
                ...running,
                state: "error",
                summary: "unknown tool",
                detail: `There is no tool called ${call.name}.`,
                seconds: seconds(started)
            });
        }

        /**
         * The class of this call, resolved before it runs and recorded on the step whatever happens.
         *
         * `never` is refused here rather than being unreachable, because it is reachable: the *name*
         * is not offered, but a model can produce any string, and `invoke_capability` takes the name
         * of a plugin verb as an argument — which is exactly where `mail.send` would arrive. The
         * refusal is an outcome, not an exception, for the same reason a rejected approval is
         * (ADR 0035): the turn continues and the model says what it could not do.
         *
         * Then raised for where the call lands and what it sends (`reach.ts`): a `write` into
         * something other people read, or a query the model wrote sent out, asks in every mode.
         */
        const declared = await registry.riskOf(operation, ctx, args);
        const { risk, note } = await chatRiskOf(this.deps.db, operation, ctx, args, declared);
        if (risk === "never") {
            return finish({
                ...running,
                risk,
                state: "error",
                summary: "not permitted",
                detail: notPermitted(call.name, args),
                seconds: seconds(started)
            });
        }

        /**
         * The gate (ADR 0035). Four classes, two modes, and one table:
         *
         * |          | `read` | `write` | `confirm` |
         * | -------- | ------ | ------- | --------- |
         * | **auto** | runs   | runs    | asks      |
         * | **ask**  | runs   | asks    | asks      |
         *
         * A refusal is an **outcome**, not a throw. The model asked for something the user said no
         * to, and the useful thing is to tell it so and let it do something else; ending the turn
         * would stop the conversation at the one moment the person is present and engaged.
         */
        const asks = risk === "confirm" || (risk === "write" && mode === "ask");
        /*
         * **A grant answers for `write` and for nothing else.**
         *
         * A grant row is keyed by `(chat, tool)` and is only ever *written* for a `write` call — but
         * a tool name is not a class. `classify` exists precisely to make one call of a tool
         * `confirm` while another is `write`: renaming a container the agent made this turn is
         * `write` and renaming somebody else's is `confirm`, and `invoke_capability`/`run_action`
         * dispatch to a whole manifest's worth of classes under one name. So consulting the grant on
         * the class it was *not* taken for let one click on "stop asking" wave through every later
         * `confirm` of that tool — the escalations of ADR 0035, the pull budget's ninth call, and
         * `importHistory` behind a grant taken for `stopImport`.
         *
         * ADR 0035: a `confirm` operation "cannot be auto-approved and cannot be stickied". This is
         * where that is true, and it has to be checked against the class of *this* call.
         */
        const waved =
            risk === "write" &&
            ((await this.deps.approvals.granted(state.chatId, state.userId, call.name)) ||
                insideOwn(operation, ctx, args));
        const attempt: Attempt = { call, operation, args, risk, note, running, started, finish };
        if (asks && !waved) {
            const stop = await this.askFirst(attempt, ctx, state, emit);
            if (stop) {
                return stop;
            }
        }

        return this.runOperation(attempt, ctx);
    }

    /**
     * Runs a call that has passed the gate. A throw becomes a failed step and a sentence for the
     * model, never an exception out of the turn.
     */
    private async runOperation(attempt: Attempt, ctx: OperationContext): Promise<CallOutcome> {
        const { call, operation, args, risk, running, started, finish } = attempt;
        try {
            const outcome = await operation.run(ctx, args);
            return finish({
                ...running,
                risk,
                state: "done",
                summary: outcome.summary,
                detail: outcome.detail,
                seconds: seconds(started)
            });
        } catch (error) {
            const message = describe(error);
            this.deps.log.debug({ err: error, tool: call.name }, "an agent tool call failed");
            finish({
                ...running,
                risk,
                state: "error",
                summary: "failed",
                detail: message,
                seconds: seconds(started)
            });
            // The model is told it failed in as many words; the step already carries the detail on
            // its own, where the row that expands is about what happened rather than about blame.
            return { kind: "result", content: `That failed: ${message}` };
        }
    }

    /**
     * The question for a call that has to ask, or the answer to it if this is the call the turn parked
     * on. Answers the outcome that stops the call — a question, or a refusal — and nothing once a
     * person has said yes.
     */
    private async askFirst(
        attempt: Attempt,
        ctx: OperationContext,
        state: TurnState,
        emit: TurnSink
    ): Promise<CallOutcome | undefined> {
        const { call, operation, args, risk, note, running, started, finish } = attempt;
        /*
         * The answer, if this is the call the turn already stopped on.
         *
         * A resumed turn arrives here with the same call and the same arguments; what has changed
         * is that there is a row with an answer in it. A question that is still pending gives
         * `undefined` and the turn parks again — which is correct rather than wasteful: the same
         * request id is reused, so nobody is asked twice.
         */
        const answered = state.awaitingApprovalId
            ? await this.deps.approvals.outcomeOf(state.awaitingApprovalId)
            : undefined;

        if (!answered) {
            const question = ((await operation.describe?.(ctx, args)) ?? `Run ${call.name}`) + note;
            const step: ChatStep = { ...running, risk, state: "awaiting", summary: question };
            // The step is kept as well as emitted, so a window that joins late — or one that
            // reloads while the turn is parked — sees what it is waiting on.
            state.steps.push(step);
            emit({ kind: "tool", step });
            return {
                kind: "ask",
                question: {
                    id: state.awaitingApprovalId ?? uuidv7(),
                    callId: call.id,
                    tool: call.name,
                    risk,
                    question,
                    args,
                    // Said in the question, because this is the one answer that reaches past the
                    // call it is about (ADR 0035).
                    grantsContents: operation.creates === true
                }
            };
        }

        if (!answered.approved) {
            return finish({
                ...running,
                risk,
                state: "error",
                summary: "declined",
                detail: answered.reason,
                seconds: seconds(started)
            });
        }
        return undefined;
    }
}

/**
 * Whether this call happens entirely **inside what the person has already approved** (ADR 0035).
 *
 * `own` is what the assistant has made in this conversation, and in ask mode nothing gets into it
 * without a yes: the call that made it was a `write`, so it asked, and only a yes let it run. So a
 * `write` whose every container argument is in the set is a call the person has already agreed to in
 * the only terms they were ever going to be offered — "yes, make that folder" is not a sentence
 * anybody means as "and ask me again before you put anything in it".
 *
 * Three properties of the check, each of which is the point rather than an implementation detail:
 *
 *  - **`write` only.** The caller checks that. `confirm` cannot be waved by anything — not by a
 *    grant, not by this — and delete is `confirm`.
 *  - **Every argument, and absent counts as outside.** `move_container` names two containers, so
 *    moving something the assistant made into a folder it did not still asks. The same rule
 *    `scope.ts` applies to a confined step, for the same reason: an argument that is skipped when it
 *    is missing is a hole shaped exactly like the calls that leave it out.
 *  - **What it makes joins the set**, so a folder approved once covers the pages put in it and the
 *    pages put in those. That is a subtree of things whose existence was consented to, and it is
 *    bounded by the yes at the root of it.
 */
function insideOwn(operation: Operation, ctx: OperationContext, args: Record<string, unknown>): boolean {
    const names = containerArgsOf(operation);
    if (names.length === 0) {
        return false;
    }
    return names.every((name) => {
        const value = args[name];
        return typeof value === "string" && ctx.own.has(value);
    });
}

/**
 * Puts a call's settled step on the rail and answers the model with its detail.
 *
 * A step for this call may already be there: the `awaiting` one this turn parked on. The
 * timeline shows one row per call, so the answer replaces the question rather than
 * arriving under it.
 */
function settleStep(steps: ChatStep[], callId: string, step: ChatStep, emit: TurnSink): CallOutcome {
    const held = steps.findIndex((entry) => entry.kind === "tool" && entry.callId === callId);
    if (held >= 0) {
        steps.splice(held, 1);
    }
    steps.push(step);
    emit({ kind: "tool", step });
    return { kind: "result", content: step.kind === "tool" ? step.detail : "" };
}

/** What the model is told about a `never` call: that it may not, and what to do instead. */
function notPermitted(name: string, args: Record<string, unknown>): string {
    return (
        `${name} is not something the assistant may do${
            typeof args.capability === "string" || typeof args.action === "string" ? ` with those arguments` : ""
        }. It reaches outside this system, or a person has to be the one who did it. ` +
        "Say what you would have done and let the user do it."
    );
}

/** A tool call's row on the rail. */
type ToolStep = Extract<ChatStep, { kind: "tool" }>;

/** A call's row while it runs: no class yet, and nothing to say about it until it settles. */
export function runningStep(callId: string, tool: string, args: Record<string, unknown>): ToolStep {
    return { kind: "tool", callId, tool, args, state: "running", summary: "", detail: "" };
}

/** One tool call while it is being decided: what it is, its class, its running row, and how it settles. */
interface Attempt {
    call: LlmToolCall;
    operation: Operation;
    args: Record<string, unknown>;
    risk: Risk;
    /** What the question adds when the chat's gate raised the class (`reach.ts`). */
    note: string;
    running: ToolStep;
    started: number;
    finish: (step: ChatStep) => CallOutcome;
}

/** What one tool call answers with: a result for the model, or a question for a person. */
type CallOutcome = { kind: "result"; content: string } | { kind: "ask"; question: TurnQuestion };

function parseArguments(raw: string): Record<string, unknown> {
    try {
        return raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

/** Seconds since `since`, to a tenth. */
export function seconds(since: number): number {
    return Math.round((Date.now() - since) / 100) / 10;
}

/** What the user is shown when something failed. Provider detail included; stack traces never. */
export function describe(error: unknown): string {
    if (error instanceof ProviderError) {
        return error.message;
    }
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}
