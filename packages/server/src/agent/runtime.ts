import type { AgentEvent, AgentMode, ChatNode, ChatStep, Risk } from "@note/protocol";
import { uuidv7 } from "uuidv7";
import type { AclService } from "../containers/acl.js";
import type { ContainerService } from "../containers/service.js";
import type { Logger } from "../logger.js";
import type { SearchService } from "../search/service.js";
import type { ApprovalService } from "./approvals.js";
import type { ChatService } from "./chats.js";
import type { MemoryStore } from "./memory.js";
import { buildMessages, contextBlock, finishingInstruction, memoryBlock, rootsBlock } from "./prompt.js";
import type { OperationRegistry } from "./operations/index.js";
import {
    buildRegistry,
    PullBudget,
    type Operation,
    type OperationContext,
    type OperationDeps
} from "./operations/index.js";
import { ProviderError, type LlmMessage, type LlmProvider, type LlmToolCall, type LlmToolSpec } from "./provider.js";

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
 *
 * Since ADR 0049 the loop is also **resumable**. It does not own the turn: it is handed the state —
 * the messages so far, the steps the timeline has been shown, the round it is on — advances it, and
 * asks its caller to write it down at every round boundary. A turn that stops on a person returns
 * `awaiting` rather than blocking, and the same call arrives again when the answer does. That is what
 * lets a turn survive a restart and a worker be given back while somebody thinks; `agent/turns.ts`
 * is the half that owns the row and the job.
 */

/**
 * How many tool rounds one turn may take before the finishing round is forced.
 *
 * **Twenty-four, and this is the chat's number only** — `workflows/runner.ts` has its own `agentRounds`
 * and is unaffected, which is the difference that makes a high bound affordable: a chat turn has
 * somebody watching it, every step streams as it happens, and both "stop" and "answer now" are one
 * click away. A workflow step running at three in the morning has none of that and keeps its four.
 *
 * It was six, and six was too few to be a bound on *thinking* rather than on *looking*. Measured on
 * 2026-08-24 against `qwen-38-27B`: "draft a reply to the most recent message in my inbox" spent its
 * six rounds reading each of the seven things in the folder and then asking each of them when it had
 * last changed, and produced a well-judged reply as **prose in the answer**, having never reached the
 * call that would have saved it. The work was done and thrown away one round short of the door.
 *
 * The real ceiling is {@link roundsBudget} below, because rounds are not the thing that runs out.
 */
const maxRounds = 24;

/**
 * ...and how large the request may grow, in characters, whichever comes first.
 *
 * A round is cheap; a round's *results* are not. `read_container` alone answers with up to 20 000
 * characters, so a bound stated only in rounds is a bound on nothing — twenty-four of those is half a
 * million characters, and the failure mode is not a long turn but a provider refusing the request
 * outright somewhere in the middle of one. Characters rather than tokens for the reason
 * {@link compactionBudget} gives: LiteLLM fronts several deployments and no tokenizer is right for
 * all of them.
 *
 * Roughly 20k tokens, which leaves room for the answer in the smallest context window behind the
 * gateway. A turn that reaches it gets the same finishing round as one that runs out of rounds — an
 * answer that says what is missing, rather than a failure.
 */
const roundsBudget = 80_000;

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

/**
 * How much conversation is worth sending before it is worth summarising, in **characters**.
 *
 * Characters rather than tokens, deliberately (ADR 0050). LiteLLM fronts several deployments and
 * there is no tokenizer that is right for all of them; a wrong count is worse than a rough one, and
 * this is a threshold for "long enough to be worth compacting" rather than an attempt to fill a
 * context window exactly. Roughly 25k characters is 6k tokens, which every deployment behind the
 * gateway has room for several times over — the point is to stop growth, not to run close to a limit.
 */
const compactionBudget = 25_000;

/** How many messages at the end are always kept verbatim: two exchanges and the prompt in hand. */
const keepVerbatim = 5;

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

/**
 * Everything a turn is in the middle of, and the whole of what a resumed turn starts from.
 *
 * `messages` is the provider-shaped conversation — the one thing that cannot be rebuilt from the
 * transcript, because it carries the tool calls the model made and the results it was given back.
 * Everything else here has a column of its own for a reason stated where it is declared.
 */
export interface TurnState {
    /** The agent node being written, which is what every event about this turn is keyed by. */
    id: string;
    /** The prompt this answer hangs from, which is the node's parent in the tree. */
    userNodeId: string;
    userId: string;
    chatId: string;
    model: string;
    /** Which round the loop is on; `maxRounds` is the last. */
    round: number;
    messages: LlmMessage[];
    steps: ChatStep[];
    answer: string;
    /** ADR 0035's `own`: what this turn has made. */
    created: string[];
    /** ADR 0035's pull budget, spent across the whole turn rather than reset by a park. */
    pullsSpent: number;
    /** The approval this turn stopped on, when it is being resumed into one. */
    awaitingApprovalId: string | null;
}

/** What a question looks like on the way out of the loop, before anybody has been asked. */
export interface TurnQuestion {
    id: string;
    callId: string;
    tool: string;
    risk: Risk;
    question: string;
    args: Record<string, unknown>;
}

export type TurnOutcome =
    { state: "done" | "aborted" } | { state: "error"; message: string } | { state: "awaiting"; question: TurnQuestion };

/** Called at every round boundary. The turn's durable spine (ADR 0049) is written here and nowhere else. */
export type TurnSave = (state: TurnState) => Promise<void>;

/** The two out-of-band controls a running turn listens to. */
export interface TurnControl {
    signal: AbortSignal;
    /** True once the user has pressed "answer now". Polled between rounds. */
    finalizing(): boolean;
}

export type TurnSink = (event: AgentEvent) => void;

export interface RuntimeDeps extends OperationDeps {
    /** What the assistant has been told to remember about this person (ADR 0050). */
    memory: MemoryStore;
    acl: AclService;
    containers: ContainerService;
    chats: ChatService;
    approvals: ApprovalService;
    search: SearchService;
    provider: LlmProvider;
    log: Logger;
}

/**
 * What a settlement is allowed to be (ADR 0074).
 *
 * Two strings and nothing else. Everything factual — which containers, and what happened to each — is
 * the platform's, so there is nothing here for a model to get wrong beyond its own prose.
 * `additionalProperties: false` with both required is what `strict: true` means to LiteLLM.
 */
const settlementSchema: Record<string, unknown> = {
    type: "object",
    additionalProperties: false,
    required: ["summary", "left"],
    properties: {
        summary: { type: "string", description: "One sentence, past tense, at most 140 characters." },
        left: { type: "string", description: "What was started and not finished, or an empty string." }
    }
};

/**
 * What a turn touched, from the record rather than from the model (ADR 0074).
 *
 * Two sources, and both are facts this process holds: `state.created` is ADR 0035's `own` — the
 * containers this turn made — and the tool steps carry the id each call was aimed at. A call that
 * failed is left out; naming a container a turn tried and failed to change would be worse than saying
 * nothing.
 *
 * How each one was touched is read off the operation's **name**, which is the one heuristic here and
 * is safe because the vocabulary is ours: everything that reads is called `read_*`, `list_*`,
 * `search_*` or `*_upstream`, and everything else that names a container changes it. A new operation
 * that broke that rule would show as "changed", which is the cautious side.
 */
export function touchedIn(state: TurnState): { containerId: string; how: "created" | "changed" | "read" }[] {
    const how = new Map<string, "created" | "changed" | "read">();
    for (const step of state.steps) {
        if (step.kind !== "tool" || step.state === "error" || step.state === "awaiting") {
            continue;
        }
        const id = step.args.containerId ?? step.args.id;
        if (typeof id !== "string" || !id) {
            continue;
        }
        const reading = /^(read|list|search)_/.test(step.tool) || /_upstream$/.test(step.tool);
        const current = how.get(id);
        // "changed" outranks "read": a container that was read and then edited was edited.
        if (!current || (current === "read" && !reading)) {
            how.set(id, reading ? "read" : "changed");
        }
    }
    // Last, so that a container this turn made is reported as made even though it was also written to.
    for (const id of state.created) {
        how.set(id, "created");
    }
    return [...how].map(([containerId, kind]) => ({ containerId, how: kind }));
}

export class AgentRuntime {
    constructor(private readonly deps: RuntimeDeps) {}

    /**
     * Prepares a turn: the guard, the model, and the user's message in the tree.
     *
     * Separate from advancing it because it happens **once**, before the work is durable, and it is
     * the only part that can fail in a way there is nothing to attach the failure to — a permission
     * refusal, an unknown chat, a node id that already exists.
     */
    async begin(request: TurnRequest): Promise<{ node: ChatNode; state: TurnState }> {
        // Writing into a chat is a write. The guard runs here, once, before anything is stored —
        // every tool the turn goes on to call runs it again for its own container.
        await this.deps.acl.require(request.userId, request.chatId, "edit");
        const chat = await this.deps.chats.ensure(request.userId, request.chatId);
        const model = request.model ?? chat.model ?? this.deps.provider.defaultModel();

        const node = await this.deps.chats.appendUser(request.chatId, {
            id: request.userNodeId,
            parentId: request.parentId,
            content: request.text,
            context: request.context
        });

        return {
            node,
            state: {
                id: request.agentNodeId,
                userNodeId: request.userNodeId,
                userId: request.userId,
                chatId: request.chatId,
                model,
                round: 0,
                messages: [],
                steps: [],
                answer: "",
                created: [],
                pullsSpent: 0,
                awaitingApprovalId: null
            }
        };
    }

    /**
     * Advances a turn until it settles, stops on a person, or is stopped.
     *
     * Called with a fresh state the first time and with the stored one on every resume, and it cannot
     * tell the difference — which is the property that makes a restart cost the round that was in
     * flight rather than the answer. `save` is called at each round boundary and after each tool
     * result, because those are the moments where the state is complete.
     */
    async advance(
        state: TurnState,
        control: TurnControl,
        emit: TurnSink,
        save: TurnSave,
        context: string[]
    ): Promise<TurnOutcome> {
        try {
            const outcome = await this.converse(state, control, emit, save, context);
            if (outcome.state === "done") {
                // The last thing a turn does, and only when it did something (ADR 0074).
                await this.settlement(state, control, save);
            }
            return outcome;
        } catch (error) {
            const message = describe(error);
            this.deps.log.warn({ err: error, chatId: state.chatId }, "agent turn failed");
            return { state: "error", message };
        }
    }

    /**
     * What this turn did, named — the chat's own use of structured output (ADR 0074, M10 item 8).
     *
     * **Only for a turn that changed something.** A question answered has nothing to settle, and a
     * model call per turn to say "answered a question" would be a tax on every conversation. What
     * decides that is the platform's own record — the containers the turn created (ADR 0035's `own`)
     * and the ones its calls named — never the model's account of itself.
     *
     * The model's part is the two things only it can write: the sentence, and what it did not finish.
     * Under a **JSON schema**, which is the point: a free-text ask for one sentence answers with three
     * and an apology, and the schema is what makes the answer a value the timeline can draw rather
     * than prose to be trimmed.
     *
     * A failure here is not a failed turn. The work is done and stored; a settlement that could not be
     * written is one row missing from a timeline, so it is logged and swallowed — and the ids are
     * still recorded, because those cost nothing and are the half that matters.
     */
    private async settlement(state: TurnState, control: TurnControl, save: TurnSave): Promise<void> {
        const touched = touchedIn(state);
        if (!touched.some((entry) => entry.how !== "read")) {
            return;
        }

        const named = await this.titles(state.userId, touched);
        let summary = "";
        let left = "";
        try {
            const answer = await this.ask(state, control, {
                name: "settlement",
                schema: settlementSchema,
                messages: [
                    {
                        role: "system",
                        content:
                            "You have just finished a turn in a chat. Say what you did, in one " +
                            "sentence, in the past tense, at most 140 characters, naming things by " +
                            "their titles rather than their ids. `left` is anything you started and " +
                            "did not finish, or an empty string. No preamble, no apology."
                    },
                    {
                        role: "user",
                        content:
                            `What you answered:\n${state.answer.slice(0, 4000)}\n\n` +
                            `What you touched:\n${named
                                .map((entry) => `- ${entry.how}: ${entry.title || entry.containerId}`)
                                .join("\n")}`
                    }
                ]
            });
            const parsed = JSON.parse(answer) as { summary?: unknown; left?: unknown };
            summary = typeof parsed.summary === "string" ? parsed.summary.trim().slice(0, 2000) : "";
            left = typeof parsed.left === "string" ? parsed.left.trim().slice(0, 2000) : "";
        } catch (error) {
            this.deps.log.warn({ err: error, chatId: state.chatId }, "could not settle the turn");
        }

        state.steps.push({ kind: "settled", summary, left, touched: named });
        await save(state);
    }

    /** The titles of what was touched, for the row — and dropping anything this user may not read. */
    private async titles(
        userId: string,
        touched: { containerId: string; how: "created" | "changed" | "read" }[]
    ): Promise<{ containerId: string; title: string; how: "created" | "changed" | "read" }[]> {
        const named: { containerId: string; title: string; how: "created" | "changed" | "read" }[] = [];
        for (const entry of touched) {
            const container = await this.deps.containers.get(userId, entry.containerId).catch(() => undefined);
            if (container) {
                named.push({ ...entry, title: container.title });
            }
        }
        return named;
    }

    /** One provider call with no tools, constrained to a schema. The whole of it, as text. */
    private async ask(
        state: TurnState,
        control: TurnControl,
        request: { name: string; schema: Record<string, unknown>; messages: LlmMessage[] }
    ): Promise<string> {
        let text = "";
        for await (const event of this.deps.provider.stream({
            model: state.model,
            messages: request.messages,
            tools: [],
            responseFormat: { name: request.name, schema: request.schema },
            signal: control.signal
        })) {
            if (event.type === "text") {
                text += event.delta;
            }
        }
        return text.trim();
    }

    /** The model/tool loop. */
    private async converse(
        state: TurnState,
        control: TurnControl,
        emit: TurnSink,
        save: TurnSave,
        context: string[]
    ): Promise<TurnOutcome> {
        const registry = await buildRegistry(this.deps);
        const offered = registry.offered();
        const specs = offered.map(toSpec);
        // One context for the whole turn, because both things on it are facts about the turn: what
        // the agent has made so far (so tidying its own output stays ordinary) and what it has spent
        // (so the ninth fetch asks). A per-call context would reset both and mean neither — and both
        // are columns, so a turn that parks for an hour still knows them when it comes back.
        const ctx: OperationContext = {
            userId: state.userId,
            own: new Set<string>(state.created),
            pulls: new PullBudget(pullBudget)
        };
        for (let spent = 0; spent < state.pullsSpent; spent += 1) {
            ctx.pulls.spend();
        }
        const mode = await this.deps.chats.mode(state.chatId);

        if (state.messages.length === 0) {
            const [conversation, roots, opened, memory] = await Promise.all([
                this.conversation(state, control, emit),
                rootsBlock(this.deps.containers, state.userId),
                contextBlock(this.deps.containers, state.userId, context),
                this.deps.memory.read(state.userId)
            ]);
            state.messages = buildMessages(
                conversation.path,
                [roots, opened, memoryBlock(memory)],
                conversation.summary
            );
        }

        const remember = async (): Promise<void> => {
            state.created = [...ctx.own];
            state.pullsSpent = ctx.pulls.spent;
            await save(state);
        };

        for (; state.round <= maxRounds; state.round += 1) {
            if (control.signal.aborted) {
                return { state: "aborted" };
            }

            /*
             * A round that was interrupted between the model's answer and its tool results — by a
             * restart, or by a person being asked something — is finished before another is started.
             * The pending calls are the ones the last assistant message asked for and no `tool`
             * message has answered, which makes the messages themselves the record of where the turn
             * had got to. Nothing that already ran is run twice.
             */
            const pending = pendingCalls(state.messages);
            if (pending.length > 0) {
                const outcome = await this.runCalls(pending, state, ctx, mode, registry, emit, remember);
                if (outcome) {
                    return outcome;
                }
                continue;
            }

            // The last round, the one after "answer now", and the one a stopped-but-not-aborted turn
            // reaches are all the same thing: no tools, and a nudge to finish. So is the one where the
            // request has grown as far as it may — checked here rather than after the call that would
            // overflow, because the point is to spend the last round answering and not to discover the
            // limit by being refused.
            const finishing = state.round === maxRounds || outgrown(state.messages) || control.finalizing();
            if (finishing) {
                // As the user, not as the system: a chat template that only allows a system message at
                // index zero rejects the whole request when one arrives at the end, and this nudge has
                // to land in the position where the model is about to speak anyway.
                state.messages.push({ role: "user", content: finishingInstruction });
            }

            const round0 = Date.now();
            let thinking = "";
            let text = "";
            let calls: LlmToolCall[] = [];

            try {
                for await (const event of this.deps.provider.stream({
                    model: state.model,
                    messages: state.messages,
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
                    state.steps.push({ kind: "thinking", text: thinking, seconds: seconds(round0) });
                }
                state.answer += text;
                await remember();
                return { state: "aborted" };
            }

            if (thinking.trim()) {
                state.steps.push({ kind: "thinking", text: thinking, seconds: seconds(round0) });
            }
            state.answer += text;

            if (calls.length === 0 || control.signal.aborted) {
                await remember();
                return { state: control.signal.aborted ? "aborted" : "done" };
            }

            // The assistant turn that asked for the tools has to be in the history, or the results
            // that follow are answers to a question the model never sees itself having asked. It is
            // written down *before* the calls run, which is what makes an interrupted round
            // resumable: the pending calls are read back from here.
            state.messages.push({ role: "assistant", content: text, toolCalls: calls });
            await remember();

            const outcome = await this.runCalls(calls, state, ctx, mode, registry, emit, remember);
            if (outcome) {
                return outcome;
            }
        }

        await remember();
        return { state: "done" };
    }

    /**
     * Runs the calls of one round, and stops at the first one that has to ask somebody.
     *
     * Returns an outcome only when the turn cannot go on: a park, or an abort. Everything else — a
     * refusal, an unknown tool, an operation that threw — is a *result* handed back to the model,
     * because the model asked for something it could not have and the useful thing is to say so.
     */
    private async runCalls(
        calls: LlmToolCall[],
        state: TurnState,
        ctx: OperationContext,
        mode: AgentMode,
        registry: OperationRegistry,
        emit: TurnSink,
        remember: () => Promise<void>
    ): Promise<TurnOutcome | undefined> {
        for (const call of calls) {
            if (state.messages.some((message) => message.role === "tool" && message.toolCallId === call.id)) {
                continue;
            }
            const outcome = await this.callTool(registry, ctx, state, mode, call, emit);
            if (outcome.kind === "ask") {
                state.awaitingApprovalId = outcome.question.id;
                await remember();
                return { state: "awaiting", question: outcome.question };
            }
            state.messages.push({ role: "tool", toolCallId: call.id, content: outcome.content });
            state.awaitingApprovalId = null;
            await remember();
        }
        return undefined;
    }

    /**
     * The conversation as it will be sent: everything since the last summary, and a new summary when
     * that is more than it is worth sending (ADR 0050).
     *
     * Compaction happens **here**, in the turn that would otherwise be too big, rather than on a timer
     * or in a background job. It is one model call, it is paid once per threshold crossing rather than
     * per turn, and the alternative — a provider answering 400 about tokens — is an error the person
     * did not cause and cannot act on.
     *
     * A summary that cannot be produced is not a turn that fails: the conversation is sent as it is,
     * and whatever the provider makes of it is a better outcome than refusing to answer at all.
     */
    private async conversation(
        state: TurnState,
        control: TurnControl,
        emit: TurnSink
    ): Promise<{ path: ChatNode[]; summary: string | null }> {
        const full = await this.deps.chats.activePath(state.chatId);
        const chat = await this.deps.chats.ensure(state.userId, state.chatId);

        const covered = chat.summaryThrough ? full.findIndex((node) => node.id === chat.summaryThrough) : -1;
        // A summary whose node is no longer on the path belongs to a branch the conversation has been
        // switched away from. It describes messages that are not being sent, so it is not sent either.
        const stale = Boolean(chat.summaryThrough) && covered < 0;
        const summary = stale ? null : chat.summary;
        const path = stale ? full : full.slice(covered + 1);

        const size = (nodes: readonly ChatNode[]): number =>
            nodes.reduce((total, node) => total + node.content.length, 0);
        if (size(path) + (summary?.length ?? 0) <= compactionBudget || path.length <= keepVerbatim) {
            return { path, summary };
        }

        const head = path.slice(0, path.length - keepVerbatim);
        try {
            const written = await this.summarise(state, control, summary, head);
            if (written) {
                const through = head.at(-1)!.id;
                await this.deps.chats.setSummary(state.chatId, written, through);
                emit({ kind: "summarised", summary: written, through });
                this.deps.log.info(
                    { chatId: state.chatId, messages: head.length },
                    "summarised the older half of a conversation"
                );
                return { path: path.slice(path.length - keepVerbatim), summary: written };
            }
        } catch (error) {
            this.deps.log.warn({ err: error, chatId: state.chatId }, "could not summarise the conversation");
        }
        return { path, summary };
    }

    /** One model call, no tools: the older messages and any previous summary, in a paragraph. */
    private async summarise(
        state: TurnState,
        control: TurnControl,
        previous: string | null,
        head: readonly ChatNode[]
    ): Promise<string> {
        const transcript = head
            .map((node) => `${node.role === "user" ? "User" : "Assistant"}: ${node.content}`)
            .join("\n\n");
        const messages: LlmMessage[] = [
            {
                role: "system",
                content:
                    "Summarise this conversation so that it can be continued without the original " +
                    "messages. Keep what was decided, what the user is trying to do, the containers " +
                    "and names that came up, and anything they said about how they want things done. " +
                    "Drop pleasantries and anything already superseded. At most 250 words, plain " +
                    "prose, no preamble."
            },
            {
                role: "user",
                content: previous
                    ? `Summary so far:\n${previous}\n\nWhat has happened since:\n${transcript}`
                    : transcript
            }
        ];

        let text = "";
        for await (const event of this.deps.provider.stream({
            model: state.model,
            messages,
            tools: [],
            signal: control.signal
        })) {
            if (event.type === "text") {
                text += event.delta;
            }
        }
        return text.trim();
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

        const finish = (step: ChatStep): CallOutcome => {
            // A step for this call may already be there: the `awaiting` one this turn parked on. The
            // timeline shows one row per call, so the answer replaces the question rather than
            // arriving under it.
            const held = steps.findIndex((entry) => entry.kind === "tool" && entry.callId === call.id);
            if (held >= 0) {
                steps.splice(held, 1);
            }
            steps.push(step);
            emit({ kind: "tool", step });
            return { kind: "result", content: step.kind === "tool" ? step.detail : "" };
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
        const waved = risk === "write" && (await this.deps.approvals.granted(state.chatId, call.name));
        if (asks && !waved) {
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
                const question = (await operation.describe?.(ctx, args)) ?? `Run ${call.name}`;
                const step: ChatStep = { ...running, risk, state: "awaiting", summary: question };
                // The step is kept as well as emitted, so a window that joins late — or one that
                // reloads while the turn is parked — sees what it is waiting on.
                steps.push(step);
                emit({ kind: "tool", step });
                return {
                    kind: "ask",
                    question: {
                        id: state.awaitingApprovalId ?? uuidv7(),
                        callId: call.id,
                        tool: call.name,
                        risk,
                        question,
                        args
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
}

/** What one tool call answers with: a result for the model, or a question for a person. */
type CallOutcome = { kind: "result"; content: string } | { kind: "ask"; question: TurnQuestion };

/**
 * The calls of the last assistant message that have no result yet.
 *
 * This is the whole of "where had the turn got to": a round is finished when every call it asked for
 * has a `tool` message, so an interrupted round names its own remaining work and nothing that already
 * ran can run again.
 */
function pendingCalls(messages: LlmMessage[]): LlmToolCall[] {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]!;
        if (message.role === "assistant") {
            const calls = message.toolCalls ?? [];
            const answered = new Set(
                messages.slice(index + 1).flatMap((later) => (later.role === "tool" ? [later.toolCallId] : []))
            );
            return calls.filter((call) => !answered.has(call.id));
        }
        if (message.role === "user") {
            return [];
        }
    }
    return [];
}

/**
 * Whether the request has grown as large as {@link roundsBudget} allows.
 *
 * The tool *arguments* count as well as the content: a `write_workflow` call is a graph, and a round
 * of those is not free just because the model was the one that wrote it.
 *
 * Exported for the test, which asserts that second half rather than re-deriving the arithmetic.
 */
export function outgrown(messages: LlmMessage[]): boolean {
    let size = 0;
    for (const message of messages) {
        size += message.content.length;
        for (const call of message.role === "assistant" ? (message.toolCalls ?? []) : []) {
            size += call.arguments.length;
        }
        if (size > roundsBudget) {
            return true;
        }
    }
    return false;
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
