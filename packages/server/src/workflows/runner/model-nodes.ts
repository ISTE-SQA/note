/**
 * The nodes that ask a model: `analyze`, which fills a declared shape, and `agent`, which runs a
 * bounded tool loop — and the retry policy both share (ADR 0149). A module of its own because the
 * prompts, the streaming, the attempt cap and the agent's tool checks are one concern the walk never
 * sees: it hands a node in and gets a {@link NodeOutcome} back.
 */

import { failedPort, type PlannedNode } from "@note/container-model";
import { duration, ModelTimeout, sleep, streamWatched, worthRetrying, type ModelStepLimits } from "../model-step.js";
import { scopeCheck, scopedOperations, type AgentScope, type ScopeCheck } from "../scope.js";
import { skillsBlock } from "../../agent/prompt.js";
import { clockBlock, timeZoneOf } from "../../agent/clock.js";
import { allSkills } from "../../agent/skills/index.js";
import type { Operation, OperationContext, OperationDeps } from "../../agent/operations/index.js";
import type { LlmMessage, LlmProvider, LlmToolCall, LlmToolSpec } from "../../agent/provider.js";
import type { Database } from "../../db/index.js";
import type { Logger } from "../../logger.js";
import type { NodeOutcome, StepContext } from "./outcome.js";

/**
 * How many tool rounds one `agent` node may take (ADR 0037).
 *
 * Four, where the chat's is six, and the difference is on purpose: a chat can be watched, interrupted
 * and told "answer now", and a workflow step has none of those. A node that has not finished in four
 * rounds is one whose task wants breaking into two nodes — which is what the canvas is *for*, and a
 * better answer than a step that grinds through a tree on a schedule.
 */
const agentRounds = 4;

/**
 * What an agent node is told about itself.
 *
 * The bound is stated because a model that knows it cannot write will not spend two rounds trying;
 * nothing depends on it having believed this, because `scope.ts` cuts the tool list down and checks
 * every call regardless. Prompt as courtesy, filter as enforcement.
 *
 * The last paragraph is the one that earns its place. Without it a model asked to tidy a folder
 * reports success having done nothing, because "I have finished" is a fluent answer to every
 * instruction; asking for what it *did* makes the empty case visible on the canvas.
 */
function agentSystemPrompt(task: string, scope: AgentScope, skills: string, clock: string): string {
    const authority =
        scope.authority === "write"
            ? "You may read, and you may make changes that do not need anybody's approval. Anything that would need a person to approve it is not available to you — do not plan around it, and say so if the task needs it."
            : "You may only read. Nothing you can call changes anything.";
    const reach =
        scope.reach === "container"
            ? "You are confined to one container and what is under it. Tools that range over everything are not available to you."
            : "You may work anywhere the owner can.";
    return [
        "You are a step in an automated workflow. Nobody is watching it run, and there is no one to ask.",
        // A scheduled step is where "today" matters most and is least checkable: nobody reads the
        // prompt, and a digest dated from the model's training year is wrong without any error.
        clock,
        authority,
        reach,
        "Do the task with the tools you have, then answer in one short paragraph.",
        "Say what you actually did — which things you changed, or that you changed nothing. Do not report success you did not have.",
        // The index, for the same reason a chat gets it and rather more so (ADR 0057): this step has
        // no conversation to work it out in, no person to ask, and a fixed number of rounds to spend.
        // A page read in round one is cheaper here than anywhere else in the product.
        skills,
        `The task is: ${task}`
    ]
        .filter((part) => part)
        .join("\n\n");
}

/** One attempt at a model step: what it came to, and whether asking again could change that. */
interface Attempt {
    outcome: NodeOutcome;
    again: boolean;
}

/** What every attempt and round of one agent node shares: its bound, model, tools and opening. */
interface AgentLoop {
    scope: AgentScope;
    model: string;
    tools: LlmToolSpec[];
    byName: Map<string, Operation>;
    check: ScopeCheck;
    opening: LlmMessage[];
    operations: OperationContext;
}

/** What the model steps need from the runner's dependencies. */
export interface ModelNodeDeps {
    db: Database;
    operations: OperationDeps;
    provider: LlmProvider;
    log: Logger;
}

/**
 * Runs `analyze` and `agent` nodes. `limits` is read at every use, so a change to the runner's
 * `modelLimits` applies to the next model call.
 */
export class ModelNodes {
    constructor(
        private readonly deps: ModelNodeDeps,
        private readonly limits: () => ModelStepLimits
    ) {}

    /**
     * The model, kept narrow (ADR 0037): it reads, it fills a shape, it calls nothing.
     *
     * The answer is constrained by the author's own JSON Schema through the provider's structured
     * output, so what lands on the ports is the shape the canvas promised rather than a paragraph the
     * next node has to parse. **Reasoning is dropped on the floor here** — it is transcript, not
     * record, and never reaches an output port or the run history.
     */
    async runAnalyze(node: PlannedNode, inputs: Record<string, unknown>): Promise<NodeOutcome> {
        const schema = node.node.config.schema as Record<string, unknown>;
        const prompt = typeof node.node.config.prompt === "string" ? node.node.config.prompt : "";
        const text = String(inputs.text ?? "");
        if (text.trim() === "") {
            return { state: "error", summary: "nothing to read", outputs: {}, error: "No text was given." };
        }

        const model =
            typeof node.node.config.model === "string" && node.node.config.model.length > 0
                ? node.node.config.model
                : this.deps.provider.defaultModel();

        // Reading and filling a shape changes nothing, so every attempt is safe to repeat.
        return this.withRetries(async (attempt) => {
            let answer = "";
            for await (const event of streamWatched(
                this.deps.provider,
                {
                    model,
                    messages: [
                        {
                            role: "system",
                            content:
                                (prompt || "Read what follows and fill in the answer.") +
                                "\n\nAnswer only with the JSON object asked for. Do not explain it."
                        },
                        { role: "user", content: text }
                    ],
                    tools: [],
                    responseFormat: { name: "answer", schema }
                },
                this.limits(),
                attempt
            )) {
                if (event.type === "text") {
                    answer += event.delta;
                }
                // `reasoning` is deliberately ignored, not stored, not returned.
            }

            return analyzeAttempt(node, answer);
        });
    }

    /**
     * The agent node: a task, a bounded tool loop, and an authority the graph declared (ADR 0037).
     *
     * ### Why this is not `AgentRuntime`
     *
     * `agent/runtime.ts` is the *chat's* loop, and almost everything that makes it good there is
     * wrong here: it appends to a chat's message tree, it streams every token to a socket somebody is
     * watching, it compacts a conversation that grows over days, and it parks on a `confirm` to ask
     * the person who is sitting there. A workflow has no chat, no watcher, and nobody to ask. Reusing
     * it would mean inventing a chat container per run and then suppressing four of its five
     * behaviours.
     *
     * What *is* shared is the part that matters: the same {@link OperationRegistry}, the same
     * `riskOf` gate, the same `OperationContext` — so a workflow cannot reach anything the chat
     * cannot, and a plugin that classifies a capability `confirm` is obeyed here without knowing this
     * code exists.
     *
     * ### The bound is a filter, not an instruction
     *
     * The scope is applied in two places, and the prompt is neither of them: the tool list is cut
     * down before the model sees it, and every call is checked against its arguments before it runs
     * (`scope.ts`). The system prompt *describes* the bound so the model does not waste rounds
     * discovering it, but nothing depends on it having read that.
     *
     * ### It ends
     *
     * `agentRounds` bounds the loop, and the last round runs with no tools and an instruction to
     * answer from what it has — the same shape as the chat's, and for the same reason: an agent that
     * cannot finish should produce a short answer saying so, not run until a queue times out.
     */
    async runAgent(node: PlannedNode, inputs: Record<string, unknown>, context: StepContext): Promise<NodeOutcome> {
        const task = typeof node.node.config.task === "string" ? node.node.config.task.trim() : "";
        if (task === "") {
            return { state: "error", summary: "no task", outputs: {}, error: "This step has no task." };
        }
        const scope: AgentScope = {
            authority: node.node.config.authority === "write" ? "write" : "read",
            reach: node.node.config.reach === "container" ? "container" : "everything",
            ...(typeof inputs.container === "string" && inputs.container.length > 0
                ? { containerId: inputs.container }
                : {})
        };
        if (scope.reach === "container" && !scope.containerId) {
            return {
                state: "error",
                summary: "no container",
                outputs: {},
                error: "This step is confined to a container and none was given."
            };
        }

        const offered = scopedOperations(context.ctx.registry, scope);
        const check = scopeCheck(this.deps.operations, context.operationContext, context.ctx.registry, scope);
        const byName = new Map(offered.map((operation) => [operation.name, operation]));
        const tools: LlmToolSpec[] = offered.map((operation) => ({
            name: operation.name,
            description: operation.description,
            parameters: operation.args
        }));

        const model =
            typeof node.node.config.model === "string" && node.node.config.model.length > 0
                ? node.node.config.model
                : this.deps.provider.defaultModel();
        const opening = await this.agentOpening(task, scope, inputs, context.operationContext.userId);
        const agent: AgentLoop = { scope, model, tools, byName, check, opening, operations: context.operationContext };
        return this.withRetries(async (signal) => this.agentAttempt(agent, signal));
    }

    /** The system prompt (task, bound, skills, clock) and the task as the opening user message. */
    private async agentOpening(
        task: string,
        scope: AgentScope,
        inputs: Record<string, unknown>,
        userId: string
    ): Promise<LlmMessage[]> {
        const material = String(inputs.text ?? "").trim();
        return [
            {
                role: "system",
                content: agentSystemPrompt(
                    task,
                    scope,
                    skillsBlock(await allSkills(this.deps.operations.plugins)),
                    clockBlock(new Date(), await timeZoneOf(this.deps.db, userId))
                )
            },
            {
                role: "user",
                content: material === "" ? task : `${task}\n\n--- What this is about ---\n${material}`
            }
        ];
    }

    /**
     * One attempt of the agent node: up to `agentRounds` rounds of model and tool calls, the last with
     * no tools, judged at the end by whether it said anything.
     */
    private async agentAttempt(agent: AgentLoop, signal: AbortSignal): Promise<Attempt> {
        const messages: LlmMessage[] = [...agent.opening];
        const used: string[] = [];
        /*
         * Asking again is safe while nothing has been done. A read-only agent can only have read;
         * a writing one that has called anything may have changed something, and a retry would
         * change it twice — so its failure is reported, not repeated (ADR 0149).
         */
        const repeatable = () => agent.scope.authority === "read" || used.length === 0;
        let answer = "";
        try {
            for (let round = 0; round < agentRounds; round += 1) {
                const last = round === agentRounds - 1;
                // The last round is given no tools at all, which is what makes the bound
                // produce an answer rather than a truncation.
                const { text, calls } = await this.agentRound(agent.model, messages, last ? [] : agent.tools, signal);
                answer = text.trim() === "" ? answer : text.trim();
                if (calls.length === 0 || last) {
                    break;
                }
                messages.push({ role: "assistant", content: text, toolCalls: calls });
                for (const call of calls) {
                    const result = await this.callForAgent(call, agent.byName, agent.check, agent.operations);
                    if (result.used) {
                        used.push(call.name);
                    }
                    messages.push({ role: "tool", content: result.content, toolCallId: call.id });
                }
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
                again: repeatable() && worthRetrying(error),
                outcome: { state: "error", summary: "the agent failed", outputs: {}, error: message }
            };
        }

        if (answer === "") {
            return {
                again: repeatable(),
                outcome: {
                    state: "error",
                    summary: "no answer",
                    outputs: {},
                    error: "The agent finished without saying anything."
                }
            };
        }
        return {
            again: false,
            outcome: {
                state: "done",
                // What it *did* rather than what it said, because that is the question a replayed
                // canvas is being read to answer. The answer itself is on the port.
                summary: used.length > 0 ? `${used.length} call(s): ${[...new Set(used)].join(", ")}` : "answered",
                outputs: { answer }
            }
        };
    }

    /** One streamed model turn of the agent loop: the text it said and the tool calls it asked for. */
    private async agentRound(
        model: string,
        messages: LlmMessage[],
        tools: LlmToolSpec[],
        signal: AbortSignal
    ): Promise<{ text: string; calls: LlmToolCall[] }> {
        let text = "";
        let calls: LlmToolCall[] = [];
        for await (const event of streamWatched(
            this.deps.provider,
            { model, messages, tools },
            this.limits(),
            signal
        )) {
            if (event.type === "text") {
                text += event.delta;
            } else if (event.type === "toolCalls") {
                calls = event.calls;
            }
            // `reasoning` is deliberately ignored, not stored, not returned.
        }
        return { text, calls };
    }

    /**
     * A model step, attempted up to `retryDelaysMs.length + 1` times (ADR 0149).
     *
     * Each attempt has its own cap, `attemptMs`; inside it, `streamWatched` gives up on a model that
     * never starts or goes quiet. An attempt that **throws** is judged by `worthRetrying`; one that
     * comes back with an outcome says for itself whether another try could help.
     *
     * The history says how many tries it took — in the summary on success and in the error on
     * failure — because "failed" after fifteen minutes of trying and "failed" at once are different
     * things to be told at seven in the morning.
     */
    private async withRetries(attempt: (signal: AbortSignal) => Promise<Attempt>): Promise<NodeOutcome> {
        const limits = this.limits();
        const tries = limits.retryDelaysMs.length + 1;
        for (let tried = 1; ; tried += 1) {
            const controller = new AbortController();
            const cap = setTimeout(
                () =>
                    controller.abort(
                        new ModelTimeout(`The model did not finish within ${duration(limits.attemptMs)}.`)
                    ),
                limits.attemptMs
            );
            let result: Attempt;
            try {
                result = await attempt(controller.signal);
            } catch (error) {
                result = {
                    again: worthRetrying(error),
                    outcome: {
                        state: "error",
                        summary: "the model failed",
                        outputs: {},
                        error: error instanceof Error ? error.message : String(error)
                    }
                };
            } finally {
                clearTimeout(cap);
            }

            const { outcome } = result;
            if (outcome.state !== "error") {
                return tried === 1 ? outcome : { ...outcome, summary: `${outcome.summary} (try ${tried})` };
            }
            if (!result.again || tried >= tries) {
                return tried === 1
                    ? outcome
                    : {
                          ...outcome,
                          summary: `${outcome.summary} (${tried} tries)`,
                          error: `Tried ${tried} times. The last time: ${outcome.error ?? outcome.summary}`
                      };
            }
            this.deps.log.warn({ tried, tries, error: outcome.error }, "a workflow model step failed; asking again");
            await sleep(limits.retryDelaysMs[tried - 1] ?? 0);
        }
    }

    /**
     * One tool call from an agent node: checked, run, and turned back into something a model can read.
     *
     * Every failure comes back as a **tool result**, never as a thrown error, and that is the whole
     * design of this function. A refusal is information: told "that container is outside the one this
     * step may work in", a model tries the right one. A run that died on the first refusal would turn
     * every bound into an outage, and the bounds are meant to be ordinary.
     */
    private async callForAgent(
        call: LlmToolCall,
        offered: Map<string, Operation>,
        check: ScopeCheck,
        ctx: OperationContext
    ): Promise<{ content: string; used: boolean }> {
        const operation = offered.get(call.name);
        if (!operation) {
            return { content: `There is no tool called ${call.name} available to this step.`, used: false };
        }
        let args: Record<string, unknown>;
        try {
            const parsed: unknown = JSON.parse(call.arguments || "{}");
            args =
                parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
                    ? (parsed as Record<string, unknown>)
                    : {};
        } catch {
            return { content: "Those arguments were not valid JSON. Try again.", used: false };
        }

        const refusal = await check(operation, args);
        if (refusal) {
            return { content: refusal, used: false };
        }
        try {
            const result = await operation.run(ctx, args);
            return { content: result.detail || result.summary, used: true };
        } catch (error) {
            return { content: `That failed: ${error instanceof Error ? error.message : String(error)}`, used: false };
        }
    }
}

/**
 * One analyze attempt's result from the model's whole answer: an object fills the result port and
 * every answer port it names; anything else is an error worth another attempt.
 */
function analyzeAttempt(node: PlannedNode, answer: string): Attempt {
    const parsed = parseJsonObject(answer);
    if (!parsed) {
        return {
            // A model that wandered off the shape once usually keeps to it the next time.
            again: true,
            outcome: {
                state: "error",
                summary: "the model did not answer in the shape",
                outputs: {},
                error: `Expected an object matching the declared shape; got ${answer.slice(0, 200)}`
            }
        };
    }

    const answers = (port: { id: string; type: string }) =>
        port.id !== "result" && port.id !== failedPort.id && port.type !== "control";
    const outputs: Record<string, unknown> = { result: parsed };
    for (const port of node.shape.outputs) {
        if (answers(port) && parsed[port.id] !== undefined) {
            outputs[port.id] = parsed[port.id];
        }
    }
    const first = node.shape.outputs.find(answers);
    return {
        again: false,
        outcome: {
            state: "done",
            summary: first ? String(outputs[first.id] ?? "").slice(0, 120) : "answered",
            outputs
        }
    };
}

/**
 * The object out of a constrained answer.
 *
 * Tolerant of a model that wrapped its JSON in a fence or preceded it with a word, because a gateway
 * that ignores `strict` is a real deployment rather than a hypothetical one — and failing the node
 * over a leading "Sure," would be a worse answer than reading past it.
 */
function parseJsonObject(text: string): Record<string, unknown> | undefined {
    const trimmed = text
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/```$/, "")
        .trim();
    const candidates = [trimmed];
    const first = trimmed.indexOf("{");
    const last = trimmed.lastIndexOf("}");
    if (first >= 0 && last > first) {
        candidates.push(trimmed.slice(first, last + 1));
    }
    for (const candidate of candidates) {
        try {
            const parsed: unknown = JSON.parse(candidate);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                return parsed as Record<string, unknown>;
            }
        } catch {
            continue;
        }
    }
    return undefined;
}
