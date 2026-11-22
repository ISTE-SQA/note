import type { AgentEvent, ChatNode, ChatNodeStatus, ChatStep } from "@note/protocol";
import { and, eq, lt, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { Database } from "../db/index.js";
import { chatTurns, type ChatTurnRow } from "../db/schema.js";
import { conflict } from "../http/errors.js";
import type { Jobs } from "../jobs/queue.js";
import type { Logger } from "../logger.js";
import type { SearchService } from "../search/service.js";
import type { ApprovalService } from "./approvals.js";
import type { ChatService } from "./chats.js";
import type { LlmMessage } from "./provider.js";
import type { AgentRuntime, TurnQuestion, TurnRequest, TurnState } from "./runtime.js";

/**
 * A turn's durable half (ADR 0009): the row, the job, and the park.
 *
 * `runtime.ts` knows how to have a conversation and nothing about how it survives one; this knows
 * nothing about models. The seam between them is {@link TurnState}, which is written down at every
 * round boundary — a round, never a token, which is the cost ADR 0009 refused to pay and this does
 * not.
 *
 * Three things follow from a turn being a job rather than the body of a socket handler:
 *
 *  - **It survives the process.** A worker that dies leaves a job the queue redelivers and a row
 *    saying where the turn had got to; the round that was in flight is re-run and nothing that
 *    already happened happens twice.
 *  - **It can stop on a person and give the worker back.** The turn parks, the approval is a row,
 *    and the answer enqueues the job again — the same shape a workflow run has had since ADR 0037.
 *  - **It is one per chat, not one per user.** Two conversations are two conversations; the unique
 *    index on `chat_id` is what makes that true even when two instances accept two frames at once.
 */

/** How many times a turn may be picked up before it is called a crash loop and stopped. */
const maxAttempts = 3;

/**
 * How much may be waiting for one running turn: messages, and bytes of them.
 *
 * Sixteen is far more than a person types while a turn runs and few enough that the round which
 * reads them is still a conversation rather than a wall. The byte bound is what actually protects the
 * next model round, since one frame may carry 100,000 characters: a megabyte holds any single frame
 * the protocol allows, whatever it is encoded in, and several ordinary ones.
 */
const maxSteeringEntries = 16;
const maxSteeringBytes = 1024 * 1024;

/**
 * How long a `running` turn may go without writing anything before the heartbeat gives up on it.
 *
 * Generous, because the thing it must not interrupt is a slow model: a queue in front of a busy GPU
 * has made a single round take minutes. With Redis the queue redelivers a dropped job long before
 * this, so in a real deployment this is the backstop for the case the queue cannot see — a process
 * that vanished with jobs that were only ever in its own memory.
 */
const staleAfterMs = 15 * 60 * 1000;

/**
 * How quiet a `running` turn has to be before it is treated as dropped rather than as busy.
 *
 * A turn writes at every round boundary and after every tool result, so a minute of silence means
 * either a very slow model round or a worker that is no longer there. Re-enqueuing one that is
 * merely slow would run it twice, which is why this is a minute rather than a moment — and why the
 * whole sweep is skipped when the queue is durable and can answer the question properly.
 */
const droppedAfterMs = 60_000;

export interface AgentTurnsDeps {
    db: Database;
    chats: ChatService;
    runtime: AgentRuntime;
    approvals: ApprovalService;
    jobs: Jobs;
    search: SearchService;
    log: Logger;
}

/** A turn as a job: its row, its queue entry, and its park on a person (see the file comment). */
export class AgentTurns {
    /**
     * Set by the composition root to whatever carries an event to the user's sockets.
     *
     * A function rather than an injected hub, for the same reason the approval service takes one: a
     * turn runs in a worker that may have no socket attached to it at all, and this file should not
     * learn what a WebSocket is to say so.
     */
    onEvent: (userId: string, chatId: string, nodeId: string, event: AgentEvent) => void = () => {};

    /**
     * The local half of stopping a turn: the controller whose `abort` ends a stream mid-token.
     *
     * The durable half is the `cancelled` column, which is what a browser attached to another
     * instance can reach. Both exist because they answer different questions — "stop now" and "do not
     * start another round".
     */
    private readonly running = new Map<string, { controller: AbortController }>();

    constructor(private readonly deps: AgentTurnsDeps) {}

    /** Registers the job handlers. A process with no workers still enqueues; it just does not consume. */
    register(): void {
        this.deps.jobs.register("agent.turn", async ({ turnId }) => {
            await this.advance(turnId);
        });
        this.deps.jobs.register("agent.tick", async () => {
            await this.tick();
        });
    }

    /**
     * The heartbeat: expire questions nobody answered, and settle turns nothing is carrying any more.
     *
     * A local timer enqueuing a **keyed** job, exactly as the workflow tick is and for the same
     * reason — several instances ticking should produce one sweep rather than one each.
     */
    start(interval = 30_000): () => void {
        const timer = setInterval(() => {
            void this.deps.jobs
                .enqueue("agent.tick", {}, { key: "tick" })
                .catch((error: unknown) => this.deps.log.error({ err: error }, "could not queue the agent tick"));
        }, interval);
        timer.unref();
        return () => clearInterval(timer);
    }

    async tick(): Promise<{ expired: number; settled: number; resumed: number }> {
        const expired = await this.deps.approvals.sweep();
        // Boot is not the only moment a turn can be left without a carrier: an instance that goes
        // away an hour into the day leaves the same row behind.
        const resumed = await this.recover();
        const stale = await this.deps.db
            .select()
            .from(chatTurns)
            .where(and(eq(chatTurns.state, "running"), lt(chatTurns.updatedAt, new Date(Date.now() - staleAfterMs))));
        for (const turn of stale) {
            await this.settle(turn, "error", "This turn was interrupted and could not be picked up again.");
        }
        return { expired, settled: stale.length, resumed };
    }

    /**
     * Everything this instance was carrying, given back to the queue.
     *
     * Called at boot **only when the queue is not durable**. With Redis a dropped job is redelivered
     * by BullMQ, which knows which jobs were actually in flight; without it there is no queue to
     * remember, and a row that says `running` after a restart is a turn nobody is carrying. Doing
     * this unconditionally would hand a second worker a turn another instance is in the middle of.
     */
    async recover(): Promise<number> {
        if (this.deps.jobs.durable) {
            return 0;
        }
        const orphans = await this.deps.db
            .select()
            .from(chatTurns)
            .where(and(eq(chatTurns.state, "running"), lt(chatTurns.updatedAt, new Date(Date.now() - droppedAfterMs))));
        for (const turn of orphans) {
            await this.deps.jobs.enqueue("agent.turn", { turnId: turn.id });
        }
        if (orphans.length > 0) {
            this.deps.log.info({ count: orphans.length }, "picked up turns that were interrupted by a restart");
        }
        return orphans.length;
    }

    /**
     * Starts a turn: the guard, the prompt in the tree, the row, the job.
     *
     * Returns as soon as the work is durable rather than when the answer is written — the socket is
     * no longer the thing holding the turn up.
     */
    async send(request: TurnRequest): Promise<void> {
        const [existing] = await this.deps.db
            .select({ id: chatTurns.id })
            .from(chatTurns)
            .where(eq(chatTurns.chatId, request.chatId))
            .limit(1);
        if (existing) {
            throw conflict("A turn is already running in this chat");
        }

        const { node, state } = await this.deps.runtime.begin(request);
        this.onEvent(request.userId, request.chatId, request.agentNodeId, { kind: "accepted", node });

        await this.deps.db.insert(chatTurns).values({
            id: state.id,
            chatId: state.chatId,
            userId: state.userId,
            userNodeId: request.userNodeId,
            parentId: request.parentId,
            model: state.model,
            state: "running"
        });
        // The answer exists in the transcript from before its first token, which is what a reload
        // during a turn reads.
        await this.write(state, "running", null);
        await this.deps.jobs.enqueue("agent.turn", { turnId: state.id });
    }

    /** The job handler: pick a turn up and carry it as far as it goes. */
    async advance(turnId: string): Promise<void> {
        const [turn] = await this.deps.db.select().from(chatTurns).where(eq(chatTurns.id, turnId)).limit(1);
        if (!turn || turn.state !== "running") {
            return;
        }
        if (turn.attempts >= maxAttempts) {
            await this.settle(turn, "error", "This turn was interrupted too often, so it was stopped.");
            return;
        }
        await this.deps.db
            .update(chatTurns)
            .set({ attempts: turn.attempts + 1, updatedAt: new Date() })
            .where(eq(chatTurns.id, turnId));

        const state: TurnState = {
            id: turn.id,
            userNodeId: turn.userNodeId,
            userId: turn.userId,
            chatId: turn.chatId,
            model: turn.model,
            round: turn.round,
            messages: turn.messages as LlmMessage[],
            steps: turn.steps as ChatStep[],
            answer: turn.answer,
            created: turn.created,
            pullsSpent: turn.pullsSpent,
            awaitingApprovalId: turn.awaitingApprovalId
        };

        const controller = new AbortController();
        this.running.set(turn.id, { controller });
        if (turn.cancelled) {
            controller.abort();
        }

        const emit = (event: AgentEvent): void => this.onEvent(turn.userId, turn.chatId, turn.id, event);
        const context = await this.contextOf(turn);

        /*
         * Picked up out of a park, which is a thing the windows have to be told.
         *
         * `awaiting_approval_id` is set when a turn stops on a question and cleared by the round that
         * gets past it, so a `running` row that still carries one is a turn somebody has just
         * answered. Without this the answer is the last thing a reader sees: the node is written at
         * every round boundary from here on, but nothing announces it, and a window that threw its
         * live turn away when the turn parked has nothing to apply the next hour of events to.
         *
         * The node is re-written as `running` first, so what the event carries is the status a reader
         * should now see rather than the one it stopped at.
         */
        if (turn.awaitingApprovalId) {
            emit({ kind: "resumed", node: await this.write(state, "running", null) });
        }

        try {
            const outcome = await this.deps.runtime.advance(
                state,
                {
                    signal: controller.signal,
                    // Read from the row rather than from a flag on this object: the button may have
                    // been pressed in a browser attached to another instance.
                    finalizing: () => this.finalizeRequested.has(turn.id),
                    // The row, always: the message may have arrived at another instance.
                    steering: () => this.takeSteering(turn.id)
                },
                emit,
                async (next) => {
                    await this.save(next);
                    await this.write(next, "running", null);
                },
                context
            );

            switch (outcome.state) {
                case "awaiting":
                    await this.park(state, outcome.question);
                    return;
                case "error":
                    await this.settle(turn, "error", outcome.message, state);
                    return;
                default:
                    await this.settle(turn, outcome.state, null, state);
                    return;
            }
        } finally {
            this.running.delete(turn.id);
            this.finalizeRequested.delete(turn.id);
        }
    }

    /** Stops the stream now, and stops the turn taking another round. */
    async abort(userId: string, chatId: string): Promise<void> {
        const [turn] = await this.deps.db
            .update(chatTurns)
            .set({ cancelled: true, updatedAt: new Date() })
            .where(and(eq(chatTurns.chatId, chatId), eq(chatTurns.userId, userId)))
            .returning();
        if (turn) {
            this.running.get(turn.id)?.controller.abort();
            // A parked turn has no worker to notice the flag, so it is settled here. What it has is
            // kept: a stopped turn is aborted, not deleted.
            if (turn.state === "awaiting") {
                await this.settle(turn, "aborted", null);
            }
        }
    }

    /** "Answer now" — finish from what has been gathered instead of taking another tool round. */
    async finalize(userId: string, chatId: string): Promise<void> {
        const [turn] = await this.deps.db
            .select({ id: chatTurns.id })
            .from(chatTurns)
            .where(and(eq(chatTurns.chatId, chatId), eq(chatTurns.userId, userId)))
            .limit(1);
        if (turn) {
            this.finalizeRequested.add(turn.id);
            await this.deps.db
                .update(chatTurns)
                .set({ finalizing: true, updatedAt: new Date() })
                .where(eq(chatTurns.id, turn.id));
        }
    }

    /**
     * Something the person wrote while a turn was running: steering (the `steer` step).
     *
     * Queued on the turn's row, which the turn reads at its next round boundary. **There may be no
     * turn**: the one it was written for can settle between the key press and this frame, and then
     * what was written is simply the next prompt — so it starts one, with the request's own ids.
     * The second queue attempt covers the one race left: a turn — usually the follow-up of the one
     * that just settled — starting between the two, which `send` refuses as a conflict.
     *
     * A parked turn takes it too, and reads it when it is answered; a stopped one hands it on as the
     * next turn when it settles.
     */
    async steer(request: TurnRequest): Promise<void> {
        /*
         * The chat's own guard, first and for both outcomes. Queuing matched the chat id and the user
         * id and nothing else, so a grantee whose access was taken away mid-turn went on steering the
         * turn they had started — writes into somebody else's transcript, since every tool the turn
         * calls still checks its own container (security review 2026-09-17, L2). `send` asks the same
         * question through `begin`; asking here as well costs one walk on a path a person takes by
         * hand.
         */
        await this.deps.runtime.authorize(request.userId, request.chatId);
        if (await this.queueSteering(request)) {
            return;
        }
        try {
            await this.send(request);
        } catch (error) {
            if (await this.queueSteering(request)) {
                return;
            }
            throw error;
        }
    }

    /**
     * Appends to the running turn's queue, answering whether there was a turn to append to.
     *
     * **The queue is bounded, in the `where` rather than around it** (security review 2026-09-17, L3).
     * Everything here is handed to the model at the next round boundary, and nothing counted it: a
     * frame is 100,000 characters and a script could send them as fast as the socket takes them, so a
     * turn's next round was whatever had been written since the last one. The bound is part of the
     * update because two frames can be appending at once, on two instances — a read followed by a
     * write would let both through and the column is the only place the count actually is.
     *
     * An update that changes nothing is either "no turn" or "that turn's queue is full", and the two
     * want different answers, so the row is asked about afterwards. Refused rather than dropped: a
     * message the person typed that goes nowhere silently is the failure this whole path exists to
     * avoid.
     */
    private async queueSteering(request: TurnRequest): Promise<boolean> {
        const entry = JSON.stringify([{ id: request.userNodeId, text: request.text }]);
        const [queued] = await this.deps.db
            .update(chatTurns)
            .set({ steering: sql`${chatTurns.steering} || ${entry}::jsonb`, updatedAt: new Date() })
            .where(
                and(
                    eq(chatTurns.chatId, request.chatId),
                    eq(chatTurns.userId, request.userId),
                    sql`jsonb_array_length(${chatTurns.steering}) < ${maxSteeringEntries}`,
                    sql`octet_length(${chatTurns.steering}::text) + ${Buffer.byteLength(entry)} <= ${maxSteeringBytes}`
                )
            )
            .returning({ id: chatTurns.id });
        if (queued) {
            return true;
        }
        const [running] = await this.deps.db
            .select({ id: chatTurns.id })
            .from(chatTurns)
            .where(and(eq(chatTurns.chatId, request.chatId), eq(chatTurns.userId, request.userId)))
            .limit(1);
        if (running) {
            throw conflict("This turn already has as much waiting for it as it can read at once");
        }
        return false;
    }

    /**
     * Takes the queue, leaving it empty.
     *
     * A plain read first, because this runs at every round boundary of every turn and the queue is
     * nearly always empty; the lock is only taken when there is something to hand over, and it is what
     * stops a message appended in the same instant from being emptied without having been read.
     */
    private async takeSteering(turnId: string): Promise<{ id: string; text: string }[]> {
        const [row] = await this.deps.db
            .select({ steering: chatTurns.steering })
            .from(chatTurns)
            .where(eq(chatTurns.id, turnId))
            .limit(1);
        if (!row || row.steering.length === 0) {
            return [];
        }
        return this.deps.db.transaction(async (tx) => {
            const [locked] = await tx
                .select({ steering: chatTurns.steering })
                .from(chatTurns)
                .where(eq(chatTurns.id, turnId))
                .for("update");
            if (!locked || locked.steering.length === 0) {
                return [];
            }
            await tx.update(chatTurns).set({ steering: [] }).where(eq(chatTurns.id, turnId));
            return locked.steering;
        });
    }

    /**
     * An answer arrived. If a turn is parked on it, carry on.
     *
     * The turn is *not* told what the answer was: it reads the row itself when it reaches the call
     * again, so an answer cannot be applied to the wrong call and a resumed turn on another instance
     * needs nothing carried to it.
     */
    async onApprovalAnswered(approvalId: string): Promise<void> {
        const [turn] = await this.deps.db
            .update(chatTurns)
            .set({ state: "running", updatedAt: new Date(), attempts: 0 })
            .where(and(eq(chatTurns.awaitingApprovalId, approvalId), eq(chatTurns.state, "awaiting")))
            .returning();
        if (!turn) {
            return;
        }
        await this.deps.jobs.enqueue("agent.turn", { turnId: turn.id });
    }

    // --- the durable half ---------------------------------------------------------------------------

    /** Set locally when "answer now" is pressed on this instance; the column is the durable copy. */
    private readonly finalizeRequested = new Set<string>();

    private async save(state: TurnState): Promise<void> {
        await this.deps.db
            .update(chatTurns)
            .set({
                round: state.round,
                messages: state.messages,
                steps: state.steps,
                answer: state.answer,
                created: state.created,
                pullsSpent: state.pullsSpent,
                awaitingApprovalId: state.awaitingApprovalId,
                updatedAt: new Date()
            })
            .where(eq(chatTurns.id, state.id));
    }

    /** The visible half: the agent node, as it stands. */
    private async write(state: TurnState, status: ChatNodeStatus, error: string | null): Promise<ChatNode> {
        return this.deps.chats.appendAgent(state.chatId, {
            id: state.id,
            parentId: state.userNodeId,
            content: state.answer,
            steps: state.steps,
            status,
            model: state.model,
            error
        });
    }

    /**
     * Stops on a person and lets go of the worker.
     *
     * The question is asked **after** the row says the turn is waiting for it, because the answer can
     * arrive in the same millisecond and on another instance: a resume that found the row still
     * `running` would be dropped, and the turn would wait for an answer that had already been given.
     */
    private async park(state: TurnState, question: TurnQuestion): Promise<void> {
        await this.deps.db
            .update(chatTurns)
            .set({ state: "awaiting", awaitingApprovalId: question.id, updatedAt: new Date() })
            .where(eq(chatTurns.id, state.id));
        const node = await this.write(state, "awaiting", null);
        this.onEvent(state.userId, state.chatId, state.id, { kind: "parked", node });
        await this.deps.approvals.request({
            userId: state.userId,
            chatId: state.chatId,
            id: question.id,
            tool: question.tool,
            risk: question.risk,
            question: question.question,
            args: question.args,
            grantsContents: question.grantsContents
        });
    }

    /**
     * The end: the node as it finally stands, the row gone, the transcript indexed.
     *
     * `state` is absent when a turn is settled by something that never carried it — the heartbeat
     * giving up on a stale row, or a stop pressed while it was parked — so the row's own copy of the
     * answer is what gets written. That copy is a round old at worst, which is the whole trade.
     */
    private async settle(
        turn: ChatTurnRow,
        status: "done" | "error" | "aborted",
        error: string | null,
        state?: TurnState
    ): Promise<void> {
        const settled = state ?? {
            id: turn.id,
            userNodeId: turn.userNodeId,
            userId: turn.userId,
            chatId: turn.chatId,
            model: turn.model,
            round: turn.round,
            messages: turn.messages as LlmMessage[],
            steps: turn.steps as ChatStep[],
            answer: turn.answer,
            created: turn.created,
            pullsSpent: turn.pullsSpent,
            awaitingApprovalId: turn.awaitingApprovalId
        };
        const node = await this.write(settled, status, error);
        // A turn that is stopped while it is parked leaves a question on somebody's screen that
        // nothing is waiting for any more.
        if (turn.awaitingApprovalId) {
            await this.deps.approvals.withdraw(turn.awaitingApprovalId);
        }
        // The queue comes back with the delete, so a message appended up to the last instant is either
        // in it or finds no row and starts a turn of its own (`steer`) — never neither.
        const [gone] = await this.deps.db
            .delete(chatTurns)
            .where(eq(chatTurns.id, turn.id))
            .returning({ steering: chatTurns.steering });
        this.onEvent(
            turn.userId,
            turn.chatId,
            turn.id,
            status === "error" ? { kind: "error", node, message: error ?? "The turn failed" } : { kind: "done", node }
        );
        // The transcript is indexed text like anything else (§3.6), so a chat is findable by what was
        // said in it. Scheduled rather than written: the index job is debounced per container.
        await this.deps.search.schedule(turn.chatId);
        // The first answer is what a conversation is named from (`nameChat`). Not awaited: the turn is
        // over, and a title is a few seconds of somebody else's model nobody should be held up by.
        if (status === "done") {
            void this.deps.runtime
                .nameChat(settled)
                .catch((thrown: unknown) =>
                    this.deps.log.warn({ err: thrown, chatId: turn.chatId }, "could not name the conversation")
                );
        }

        const unread = gone?.steering ?? [];
        if (unread.length > 0) {
            await this.followUp(turn, unread);
        }
    }

    /**
     * What was written during a turn that ended before reading it, asked as the next turn.
     *
     * Lost is the one thing it must not be: the person pressed Enter and watched it appear. Stopping
     * the turn is included on purpose — "stop, do this instead" is the most ordinary steering there
     * is. The prompt's node takes the first message's id, which is the id the window drew it under.
     */
    private async followUp(turn: ChatTurnRow, unread: { id: string; text: string }[]): Promise<void> {
        try {
            await this.send({
                userId: turn.userId,
                chatId: turn.chatId,
                userNodeId: unread[0]!.id,
                agentNodeId: randomUUID(),
                parentId: turn.id,
                text: unread.map((entry) => entry.text).join("\n\n"),
                model: turn.model,
                context: await this.contextOf(turn)
            });
        } catch (error) {
            this.deps.log.warn({ err: error, chatId: turn.chatId }, "could not ask what was written during a turn");
        }
    }

    private async contextOf(turn: ChatTurnRow): Promise<string[]> {
        const node = await this.deps.chats.node(turn.chatId, turn.userNodeId);
        return node?.context ?? [];
    }
}
