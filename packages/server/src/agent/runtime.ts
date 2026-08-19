import type { AgentEvent, AgentMode, ChatNode, ChatStep } from "@note/protocol";
import type { AclService } from "../containers/acl.js";
import type { ContainerService } from "../containers/service.js";
import type { Logger } from "../logger.js";
import type { SearchService } from "../search/service.js";
import type { ApprovalService } from "./approvals.js";
import type { ChatService } from "./chats.js";
import { buildMessages, contextBlock, finishingInstruction, rootsBlock } from "./prompt.js";
import type { OperationRegistry } from "./operations/index.js";
import {
    buildRegistry,
    PullBudget,
    type Operation,
    type OperationContext,
    type OperationDeps
} from "./operations/index.js";
import { ProviderError, type LlmProvider, type LlmToolCall, type LlmToolSpec } from "./provider.js";

/**
 * One turn, from the user's message to the settled answer (Note.md §8.1).
 *
 * The loop is the classical one — ask the model, run whatever tools it asked for, ask again with the
 * results — with three properties that are worth naming because they are what makes it usable rather
 * than merely correct:
 *
 *  - **It streams.** Every token, every thinking fragment and every tool call is emitted as it
 *    happens, because a research turn takes ten seconds and a spinner for ten seconds is indistinguishable
 *    from a hang.
 *  - **It ends.** `maxRounds` bounds the tool loop, and the round after the last one runs with no
 *    tools at all and an instruction to answer from what it has. A model that would otherwise search
 *    forever produces an incomplete answer that says it is incomplete, which is the useful failure.
 *  - **It is interruptible.** Stopping keeps the partial answer (`aborted`); "answer now" skips
 *    straight to the finishing round. Both are the same mechanism as the bound above.
 *
 * What it never does is act on its own: a turn exists because somebody sent a message, and nothing
 * here runs on a timer.
 */

/** How many tool rounds one turn may take before the finishing round is forced. */
const maxRounds = 6;

/**
 * ADR 0035's pull budget: how many calls into a plugin's service one turn may make before the next
 * one has to be asked about.
 *
 * A bound that can be asked for repeatedly is not a bound. Every individual fetch a mirror offers is
 * bounded — one wiki page, one more page of a room's history — and eight of them in a row is the
 * unbounded fetch those bounds were there to prevent, arrived at slowly. Eight is enough for any
 * research task anybody has described and few enough that a loop is stopped inside one turn.
 */
const pullBudget = 8;

export interface TurnRequest {
    userId: string;
    chatId: string;
    userNodeId: string;
    agentNodeId: string;
    parentId: string | null;
    text: string;
    model?: string | undefined;
    context: string[];
}

/** The two out-of-band controls a running turn listens to. */
export interface TurnControl {
    signal: AbortSignal;
    /** True once the user has pressed "answer now". Polled between rounds. */
    finalizing(): boolean;
}

export type TurnSink = (event: AgentEvent) => void;

export interface RuntimeDeps extends OperationDeps {
    acl: AclService;
    containers: ContainerService;
    chats: ChatService;
    approvals: ApprovalService;
    search: SearchService;
    provider: LlmProvider;
    log: Logger;
}

export class AgentRuntime {
    constructor(private readonly deps: RuntimeDeps) {}

    async run(request: TurnRequest, control: TurnControl, emit: TurnSink): Promise<void> {
        // Writing into a chat is a write. The guard runs here, once, before anything is stored — every
        // tool the turn goes on to call runs it again for its own container.
        await this.deps.acl.require(request.userId, request.chatId, "edit");
        const chat = await this.deps.chats.ensure(request.userId, request.chatId);
        const model = request.model ?? chat.model ?? this.deps.provider.defaultModel();

        const userNode = await this.deps.chats.appendUser(request.chatId, {
            id: request.userNodeId,
            parentId: request.parentId,
            content: request.text,
            context: request.context
        });
        emit({ kind: "accepted", node: userNode });

        const steps: ChatStep[] = [];
        let answer = "";
        try {
            answer = await this.converse(request, control, emit, model, steps);
        } catch (error) {
            const message = describe(error);
            this.deps.log.warn({ err: error, chatId: request.chatId }, "agent turn failed");
            const node = await this.settle(request, steps, answer, "error", model, message);
            emit({ kind: "error", node, message });
            return;
        }

        const status = control.signal.aborted ? "aborted" : "done";
        const node = await this.settle(request, steps, answer, status, model, null);
        emit({ kind: "done", node });
        // The transcript is indexed text like anything else (§3.6), so a chat is findable by what was
        // said in it. Scheduled rather than written: the index job is debounced per container.
        await this.deps.search.schedule(request.chatId);
    }

    /** The model/tool loop. Returns the answer text; throws only on a provider failure. */
    private async converse(
        request: TurnRequest,
        control: TurnControl,
        emit: TurnSink,
        model: string,
        steps: ChatStep[]
    ): Promise<string> {
        const registry = await buildRegistry(this.deps);
        const offered = registry.offered();
        const specs = offered.map(toSpec);
        // One context for the whole turn, because both things on it are facts about the turn: what
        // the agent has made so far (so tidying its own output stays ordinary) and what it has spent
        // (so the ninth fetch asks). A per-call context would reset both and mean neither.
        const ctx: OperationContext = {
            userId: request.userId,
            own: new Set<string>(),
            pulls: new PullBudget(pullBudget)
        };
        const mode = await this.deps.chats.mode(request.chatId);

        const path = await this.deps.chats.activePath(request.chatId);
        const [roots, context] = await Promise.all([
            rootsBlock(this.deps.containers, request.userId),
            contextBlock(this.deps.containers, request.userId, request.context)
        ]);
        const messages = buildMessages(path, [roots, context]);

        let answer = "";
        for (let round = 0; round <= maxRounds; round += 1) {
            if (control.signal.aborted) {
                return answer;
            }
            // The last round, the one after "answer now", and the one a stopped-but-not-aborted turn
            // reaches are all the same thing: no tools, and a nudge to finish.
            const finishing = round === maxRounds || control.finalizing();
            if (finishing) {
                // As the user, not as the system: a chat template that only allows a system message at
                // index zero rejects the whole request when one arrives at the end, and this nudge has
                // to land in the position where the model is about to speak anyway.
                messages.push({ role: "user", content: finishingInstruction });
            }

            const round0 = Date.now();
            let thinking = "";
            let text = "";
            let calls: LlmToolCall[] = [];

            try {
                for await (const event of this.deps.provider.stream({
                    model,
                    messages,
                    tools: finishing ? [] : specs,
                    signal: control.signal
                })) {
                    if (control.signal.aborted) {
                        break;
                    }
                    switch (event.type) {
                        case "reasoning":
                            thinking += event.delta;
                            emit({ kind: "thinking", delta: event.delta });
                            break;
                        case "text":
                            text += event.delta;
                            emit({ kind: "delta", text: event.delta });
                            break;
                        case "toolCalls":
                            calls = event.calls;
                            break;
                    }
                }
            } catch (error) {
                // Stopping mid-stream aborts the underlying fetch, and an aborted fetch throws. That
                // is the *expected* end of a stopped turn, not a failure: what was streamed so far is
                // kept and the turn settles as `aborted` a few lines below.
                if (!control.signal.aborted) {
                    throw error;
                }
                if (thinking.trim()) {
                    steps.push({ kind: "thinking", text: thinking, seconds: seconds(round0) });
                }
                return answer + text;
            }

            if (thinking.trim()) {
                steps.push({ kind: "thinking", text: thinking, seconds: seconds(round0) });
            }
            answer += text;

            if (calls.length === 0 || control.signal.aborted) {
                return answer;
            }

            // The assistant turn that asked for the tools has to be in the history, or the results
            // that follow are answers to a question the model never sees itself having asked.
            messages.push({ role: "assistant", content: text, toolCalls: calls });
            for (const call of calls) {
                const result = await this.callTool(registry, ctx, request.chatId, mode, call, emit, steps);
                messages.push({ role: "tool", toolCallId: call.id, content: result });
            }
        }
        return answer;
    }

    /**
     * Runs one tool call and reports it twice: to the UI as a step, and to the model as a result.
     *
     * A failure is a *result*, never an exception. The model asked for something it could not have —
     * a container the user cannot read, an id it invented, markdown into a container whose content is
     * not markdown — and the useful thing to do is tell it so and let it try something else. Only a
     * provider failure ends a turn.
     */
    private async callTool(
        registry: OperationRegistry,
        ctx: OperationContext,
        chatId: string,
        mode: AgentMode,
        call: LlmToolCall,
        emit: TurnSink,
        steps: ChatStep[]
    ): Promise<string> {
        const started = Date.now();
        // A model that produced invalid JSON gets an empty argument object and, a moment later, the
        // operation's own complaint about what is missing — which it can act on. Refusing the call
        // here would end the turn over a typo.
        const args = parseArguments(call.arguments);

        const running: ChatStep = {
            kind: "tool",
            callId: call.id,
            tool: call.name,
            args,
            state: "running",
            summary: "",
            detail: ""
        };
        emit({ kind: "tool", step: running });

        const finish = (step: ChatStep): string => {
            steps.push(step);
            emit({ kind: "tool", step });
            return step.kind === "tool" ? step.detail : "";
        };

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
         */
        const risk = await registry.riskOf(operation, ctx, args);
        if (risk === "never") {
            return finish({
                ...running,
                risk,
                state: "error",
                summary: "not permitted",
                detail:
                    `${call.name} is not something the assistant may do${
                        typeof args.capability === "string" || typeof args.action === "string"
                            ? ` with those arguments`
                            : ""
                    }. It reaches outside this system, or a person has to be the one who did it. ` +
                    "Say what you would have done and let the user do it.",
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
        if (asks && !(await this.deps.approvals.granted(chatId, call.name))) {
            const question = (await operation.describe?.(ctx, args)) ?? `Run ${call.name}`;
            // The step goes to `awaiting` first, so every window shows what the turn is waiting on
            // even before the dialog is drawn — and so a window that joins late sees it too.
            emit({ kind: "tool", step: { ...running, risk, state: "awaiting", summary: question } });
            const answer = await this.deps.approvals.ask({
                userId: ctx.userId,
                chatId,
                tool: call.name,
                risk,
                question,
                args
            });
            if (!answer.approved) {
                return finish({
                    ...running,
                    risk,
                    state: "error",
                    summary: "declined",
                    detail: answer.reason,
                    seconds: seconds(started)
                });
            }
        }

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
            return finish({
                ...running,
                risk,
                state: "error",
                summary: "failed",
                detail: message,
                seconds: seconds(started)
            }).replace(message, `That failed: ${message}`);
        }
    }

    private async settle(
        request: TurnRequest,
        steps: ChatStep[],
        answer: string,
        status: "done" | "error" | "aborted",
        model: string,
        error: string | null
    ): Promise<ChatNode> {
        return this.deps.chats.appendAgent(request.chatId, {
            id: request.agentNodeId,
            parentId: request.userNodeId,
            content: answer,
            steps,
            status,
            model,
            error
        });
    }
}

function parseArguments(raw: string): Record<string, unknown> {
    try {
        return raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

function seconds(since: number): number {
    return Math.round((Date.now() - since) / 100) / 10;
}

/** What the user is shown when something failed. Provider detail included; stack traces never. */
function describe(error: unknown): string {
    if (error instanceof ProviderError) {
        return error.message;
    }
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}

/**
 * An operation as the provider wants it. The two vocabularies are close enough that this is a rename
 * and far enough apart that it should happen in one place: `result` has no counterpart in a tool
 * spec at all, because a model reads the prose and a workflow reads the shape (ADR 0037 item 2).
 */
function toSpec(operation: Operation): LlmToolSpec {
    return { name: operation.name, description: operation.description, parameters: operation.args };
}
