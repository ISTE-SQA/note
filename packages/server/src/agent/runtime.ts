import type { AgentEvent, AgentMode, ChatNode, ChatStep, Risk } from "@note/protocol";
import type { AclService } from "../containers/acl.js";
import type { ContainerService } from "../containers/service.js";
import type { Logger } from "../logger.js";
import type { SearchService } from "../search/service.js";
import type { ApprovalService } from "./approvals.js";
import type { ChatService } from "./chats.js";
import type { MemoryStore } from "./memory.js";
import { authorNames, authorsOf } from "./authors.js";
import { buildMessages, contextBlock, finishingInstruction, memoryBlock, rootsBlock, skillsBlock } from "./prompt.js";
import { clockBlock, timeZoneOf } from "./clock.js";
import { allSkills } from "./skills/index.js";
import type { OperationRegistry } from "./operations/index.js";
import {
    buildRegistry,
    PullBudget,
    type Operation,
    type OperationContext,
    type OperationDeps
} from "./operations/index.js";
import type { LlmMessage, LlmProvider, LlmToolCall, LlmToolSpec } from "./provider.js";
import { nameConversation } from "./runtime/chat-title.js";
import { conversationToSend } from "./runtime/compaction.js";
import { describe, runningStep, seconds, ToolCalls } from "./runtime/tool-calls.js";

/**
 * One turn, from the user's message to the settled answer.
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
 * Since ADR 0009 the loop is also **resumable**. It does not own the turn: it is handed the state —
 * the messages so far, the steps the timeline has been shown, the round it is on — advances it, and
 * asks its caller to write it down at every round boundary. A turn that stops on a person returns
 * `awaiting` rather than blocking, and the same call arrives again when the answer does. That is what
 * lets a turn survive a restart and a worker be given back while somebody thinks; `agent/turns.ts`
 * is the half that owns the row and the job.
 */

/**
 * How many tool rounds one turn may take before the finishing round is forced.
 *
 * **Twenty-four, and this is the chat's number only** — `workflows/runner/model-nodes.ts` has its own
 * `agentRounds` and is unaffected, which is the difference that makes a high bound affordable: a chat turn has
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
 * `compactionBudget` (runtime/compaction.ts) gives: LiteLLM fronts several deployments and no tokenizer is right for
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
    /** Whether yes also covers what goes inside what this call makes (ADR 0035). */
    grantsContents: boolean;
}

export type TurnOutcome =
    | { state: "done" | "aborted" }
    | { state: "error"; message: string }
    | { state: "awaiting"; question: TurnQuestion };

/** Called at every round boundary. The turn's durable spine (ADR 0009) is written here and nowhere else. */
export type TurnSave = (state: TurnState) => Promise<void>;

/** The two out-of-band controls a running turn listens to. */
export interface TurnControl {
    signal: AbortSignal;
    /** True once the user has pressed "answer now". Polled between rounds. */
    finalizing(): boolean;
    /**
     * Takes what the person has written since the last round boundary (the `steer` step), emptying
     * the queue as it does. Optional so a caller with no composer — a test, a workflow — need not
     * pretend to have one.
     */
    steering?(): Promise<{ id: string; text: string }[]>;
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
    /** The model that names a conversation (`LLM_TITLE_MODEL`); absent or empty uses the turn's own. */
    titleModel?: string;
}
/** The conversation loop of one turn, with no knowledge of how the turn is stored (see the file comment). */
export class AgentRuntime {
    /** The gate, the question and the run of each tool call the model asks for. */
    private readonly toolCalls: ToolCalls;

    constructor(private readonly deps: RuntimeDeps) {
        this.toolCalls = new ToolCalls(deps);
    }

    /**
     * The guard a turn is written under, asked without starting one.
     *
     * Exists because {@link begin} is not the only way into a running turn: steering appends to the
     * row of one that is already going, and that path never asked (security review 2026-09-17, L2).
     * It lives here rather than in `turns.ts` so that the two doors ask the same question of the same
     * service, which is what ADR 0002's "one guard" means in practice.
     */
    async authorize(userId: string, chatId: string): Promise<void> {
        await this.deps.acl.require(userId, chatId, "edit");
    }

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
        await this.authorize(request.userId, request.chatId);
        const chat = await this.deps.chats.ensure(request.userId, request.chatId);
        const model = request.model ?? chat.model ?? this.deps.provider.defaultModel();

        const node = await this.deps.chats.appendUser(request.chatId, {
            id: request.userNodeId,
            parentId: request.parentId,
            content: request.text,
            context: request.context,
            authorId: request.userId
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
     * Names the conversation from its first exchange, once the first answer has settled. Best effort
     * and off the turn's path; see {@link nameConversation}.
     */
    nameChat(state: TurnState): Promise<void> {
        return nameConversation(this.deps, state);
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
            return await this.converse(state, control, emit, save, context);
        } catch (error) {
            const message = describe(error);
            this.deps.log.warn({ err: error, chatId: state.chatId }, "agent turn failed");
            return { state: "error", message };
        }
    }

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
        const { ctx, recorded } = await this.turnContext(state);
        // The prompting person's mode, not the chat's: an `auto` somebody else chose is not theirs (M13).
        const mode = await this.deps.chats.mode(state.chatId, state.userId);

        if (state.messages.length === 0) {
            await this.openConversation(state, control, emit, context);
        }

        const remember = (): Promise<void> => this.remember(state, ctx, recorded, save);
        const turn: Turn = { state, control, emit, ctx, mode, registry, remember };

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
                const outcome = await this.runCalls(pending, turn);
                if (outcome) {
                    return outcome;
                }
                continue;
            }

            const outcome = await this.modelRound(turn, specs);
            if (outcome) {
                return outcome;
            }
        }

        await remember();
        return { state: "done" };
    }

    /**
     * Asks the model for one round and acts on what it said: the answer that settles the turn,
     * narration before the person's steering, or the tools it asked for, run.
     *
     * Answers an outcome when the turn stops here, and nothing when another round follows.
     */
    private async modelRound(turn: Turn, specs: LlmToolSpec[]): Promise<TurnOutcome | undefined> {
        const { state, control, emit, remember } = turn;
        const finishing = await this.prepareRound(state, control, emit, remember);

        const round0 = Date.now();
        const { thinking, text, calls, interrupted } = await this.streamRound(
            state,
            control,
            emit,
            finishing ? [] : specs
        );
        if (thinking.trim()) {
            state.steps.push({ kind: "thinking", text: thinking, seconds: seconds(round0) });
        }
        if (interrupted) {
            state.answer += text;
            await remember();
            return { state: "aborted" };
        }

        /*
         * A round that would have been the answer, except that the person has said something
         * since it started. Answering past them would ignore what they just wrote, so the text
         * becomes narration — a row, as for any round that goes on — and the loop takes another
         * round with their message in it.
         */
        if (calls.length === 0 && !control.signal.aborted && !finishing) {
            const said = text;
            if (await this.steer(state, control, emit, () => said)) {
                await remember();
                return undefined;
            }
        }

        if (calls.length === 0 || control.signal.aborted) {
            // Nothing follows, so this round's text is the answer.
            state.answer += text;
            await remember();
            return { state: control.signal.aborted ? "aborted" : "done" };
        }

        /*
         * The round goes on, so what it said was narration and not the reply: a row on the rail,
         * in the place it was said, rather than a paragraph appended to an answer that has not
         * been written yet. Appending it was how a turn's whole commentary — "Found the Samples
         * directory", "All three steps exist" — ended up collected under a rail it was describing
         * step by step, in the place where the answer goes.
         */
        if (text.trim()) {
            state.steps.push({ kind: "said", text });
        }

        // The assistant turn that asked for the tools has to be in the history, or the results
        // that follow are answers to a question the model never sees itself having asked. It is
        // written down *before* the calls run, which is what makes an interrupted round
        // resumable: the pending calls are read back from here.
        state.messages.push({ role: "assistant", content: text, toolCalls: calls });
        await remember();

        return this.runCalls(calls, turn);
    }

    /**
     * One context for the whole turn, because both things on it are facts about the turn: what
     * the agent has made so far (so tidying its own output stays ordinary) and what it has spent
     * (so the ninth fetch asks). A per-call context would reset both and mean neither — and both
     * are columns, so a turn that parks for an hour still knows them when it comes back.
     *
     * `recorded` is what is already written down as owned, so {@link remember} writes only what is new.
     */
    private async turnContext(state: TurnState): Promise<{ ctx: OperationContext; recorded: Set<string> }> {
        /*
         * What the conversation has already made, from before this turn (ADR 0035).
         *
         * `state.created` is this turn's half and is all there used to be — which meant the set was
         * empty again at the start of every message, and "the folder you just approved" stopped
         * being a fact the moment the turn that made it settled. The union is the whole of it.
         */
        // This person's half of the set: what somebody else's yes made is not a yes of theirs (M13).
        const owned = await this.deps.approvals.ownedIn(state.chatId, state.userId);
        const ctx: OperationContext = {
            userId: state.userId,
            own: new Set<string>([...owned, ...state.created]),
            pulls: new PullBudget(pullBudget)
        };
        const recorded = new Set<string>(owned);
        for (let spent = 0; spent < state.pullsSpent; spent += 1) {
            ctx.pulls.spend();
        }
        return { ctx, recorded };
    }

    /** The first messages of a fresh turn: the system blocks, then the conversation so far. */
    private async openConversation(
        state: TurnState,
        control: TurnControl,
        emit: TurnSink,
        context: string[]
    ): Promise<void> {
        const [conversation, roots, opened, memory, skills, timeZone] = await Promise.all([
            conversationToSend(this.deps, state, control, emit),
            rootsBlock(this.deps.containers, state.userId),
            contextBlock(this.deps.containers, state.userId, context),
            this.deps.memory.read(state.userId),
            allSkills(this.deps.plugins),
            timeZoneOf(this.deps.db, state.userId)
        ]);
        const names = await authorNames(this.deps.db, [state.userId, ...authorsOf(conversation.path)]);
        state.messages = buildMessages(
            conversation.path,
            // The clock first, because it is true of every turn and of nothing on the screen. The
            // skills last, after what is true of this person and this screen: the index is a
            // menu, and a menu reads better under the thing it is a menu for.
            [
                clockBlock(new Date(), timeZone),
                roots,
                opened.text,
                memoryBlock(memory),
                skillsBlock(skills, opened.types)
            ],
            conversation.summary,
            { userId: state.userId, names }
        );
    }

    /** Copies the turn's context back onto its state, records what it made, and saves. */
    private async remember(
        state: TurnState,
        ctx: OperationContext,
        recorded: Set<string>,
        save: TurnSave
    ): Promise<void> {
        state.created = [...ctx.own];
        state.pullsSpent = ctx.pulls.spent;
        // Written before the turn's own row, so a crash between the two leaves a conversation
        // that knows about a container it made rather than one that has forgotten it.
        const fresh = state.created.filter((id) => !recorded.has(id));
        if (fresh.length > 0) {
            await this.deps.approvals.recordOwned(state.chatId, state.userId, fresh);
            for (const id of fresh) {
                recorded.add(id);
            }
        }
        await save(state);
    }

    /**
     * Decides whether this round is the finishing one, after handing over any steering, and if it is
     * puts the nudge to finish into the history. Answers whether it is.
     */
    private async prepareRound(
        state: TurnState,
        control: TurnControl,
        emit: TurnSink,
        remember: () => Promise<void>
    ): Promise<boolean> {
        // The last round, the one after "answer now", and the one a stopped-but-not-aborted turn
        // reaches are all the same thing: no tools, and a nudge to finish. So is the one where the
        // request has grown as far as it may — checked here rather than after the call that would
        // overflow, because the point is to spend the last round answering and not to discover the
        // limit by being refused.
        let finishing = state.round === maxRounds || outgrown(state.messages) || control.finalizing();

        // What the person said while the last round ran, handed over before this one asks the
        // model anything. Not into a finishing round: that round cannot act on it, and what is
        // left unread when the turn settles becomes the next turn instead of an instruction
        // this one had no rounds left to follow.
        if (!finishing && (await this.steer(state, control, emit))) {
            await remember();
            finishing = outgrown(state.messages);
        }
        if (finishing) {
            // As the user, not as the system: a chat template that only allows a system message at
            // index zero rejects the whole request when one arrives at the end, and this nudge has
            // to land in the position where the model is about to speak anyway.
            state.messages.push({ role: "user", content: finishingInstruction });
        }
        return finishing;
    }

    /**
     * One model call, streamed to the window as it arrives: what it thought, what it said, and the
     * tools it asked for.
     *
     * `interrupted` is a stream that threw because the turn was stopped — the only throw it swallows.
     */
    private async streamRound(
        state: TurnState,
        control: TurnControl,
        emit: TurnSink,
        tools: LlmToolSpec[]
    ): Promise<{ thinking: string; text: string; calls: LlmToolCall[]; interrupted: boolean }> {
        let thinking = "";
        let text = "";
        let calls: LlmToolCall[] = [];

        try {
            for await (const event of this.deps.provider.stream({
                model: state.model,
                messages: state.messages,
                tools,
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
                    case "toolStart":
                        // A row for the call while its arguments are still being written, so the
                        // rail says what is coming instead of nothing (see `toolStart`). Only
                        // emitted, never stored: `callTool` emits the real step under the same
                        // `callId` a moment after the stream ends, and that one replaces it.
                        emit({ kind: "tool", step: runningStep(event.id, event.name, {}) });
                        break;
                    case "toolCalls":
                        calls = event.calls;
                        break;
                }
            }
        } catch (error) {
            // Stopping mid-stream aborts the underlying fetch, and an aborted fetch throws. That
            // is the *expected* end of a stopped turn, not a failure: what was streamed so far is
            // kept and the turn settles as `aborted` in the caller.
            if (!control.signal.aborted) {
                throw error;
            }
            return { thinking, text, calls, interrupted: true };
        }
        return { thinking, text, calls, interrupted: false };
    }

    /**
     * Hands the person's steering to the model: a user message and a `steer` row per message.
     *
     * `before` is the text of a round that was about to be the answer. It goes onto the rail and into
     * the history ahead of the steering — in the order it was said — which is also what the window
     * does with the answer it was streaming the moment the row arrives (`state.ts`).
     *
     * Answers whether anything arrived, so a caller can tell a round boundary that changed the
     * conversation from one that did not. The caller saves.
     */
    private async steer(
        state: TurnState,
        control: TurnControl,
        emit: TurnSink,
        before?: () => string
    ): Promise<boolean> {
        const arrived = control.steering ? await control.steering() : [];
        if (arrived.length === 0) {
            return false;
        }
        const text = before?.() ?? "";
        if (text.trim()) {
            state.steps.push({ kind: "said", text });
            state.messages.push({ role: "assistant", content: text });
        }
        for (const message of arrived) {
            const step: ChatStep = { kind: "steer", id: message.id, text: message.text };
            state.steps.push(step);
            state.messages.push({ role: "user", content: message.text });
            emit({ kind: "tool", step });
        }
        return true;
    }

    /**
     * Runs the calls of one round, and stops at the first one that has to ask somebody.
     *
     * Returns an outcome only when the turn cannot go on: a park, or an abort. Everything else — a
     * refusal, an unknown tool, an operation that threw — is a *result* handed back to the model,
     * because the model asked for something it could not have and the useful thing is to say so.
     */
    private async runCalls(calls: LlmToolCall[], turn: Turn): Promise<TurnOutcome | undefined> {
        const { state, ctx, mode, registry, emit, remember } = turn;
        for (const call of calls) {
            if (state.messages.some((message) => message.role === "tool" && message.toolCallId === call.id)) {
                continue;
            }
            const outcome = await this.toolCalls.callTool(registry, ctx, state, mode, call, emit);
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
}

/** What every round of one turn works against: its state, its controls, and where its calls run. */
interface Turn {
    state: TurnState;
    control: TurnControl;
    emit: TurnSink;
    ctx: OperationContext;
    mode: AgentMode;
    registry: OperationRegistry;
    /** Saves the turn at a boundary (see `remember`). */
    remember: () => Promise<void>;
}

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

/**
 * An operation as the provider wants it. The two vocabularies are close enough that this is a rename
 * and far enough apart that it should happen in one place: `result` has no counterpart in a tool
 * spec at all, because a model reads the prose and a workflow reads the shape (ADR 0037 item 2).
 */
function toSpec(operation: Operation): LlmToolSpec {
    return { name: operation.name, description: operation.description, parameters: operation.args };
}
