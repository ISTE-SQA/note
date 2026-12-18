import { approvalAnswers, type ApprovalAnswer, type ApprovalRequest, type Risk } from "@note/protocol";
import { and, eq, gt, isNull, lte, or } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Database } from "../db/index.js";
import { agentApprovals, agentGrants, agentOwned, type AgentApprovalRow } from "../db/schema.js";
import type { Logger } from "../logger.js";

/**
 * Stopping on a person, and waiting for them (ADR 0035; durable since ADR 0009).
 *
 * A turn used to be a pure function of the conversation: it started, it ran, it settled. This is what
 * breaks that, on purpose — a `confirm` operation stops until somebody answers — and the shape of the
 * break is the part worth being careful about.
 *
 * **An approval is addressed to a person, not to a chat.** That is the decision ADR 0037 flagged as
 * expensive to undo, and it is why everything here is keyed by `userId` and why `chatId` is nullable.
 * A workflow running on a timer at three in the morning has no composer to ask in and still has to be
 * able to stop.
 *
 * **Every socket of the user sees it, and the first answer wins.** Somebody with two windows open must
 * be able to answer in the one they are looking at, and a request that only reached the window that
 * started the turn would look like a hang everywhere else. The first answer wins by an UPDATE with
 * `state = 'pending'` in its WHERE clause, so two windows racing is one row changing once.
 *
 * **A question is a row, not a promise.** It was a promise, and the consequence was that a deploy
 * destroyed every question on every screen: the dialog stayed up and answered nothing, and the turn
 * behind it was gone. Now the row outlives the process that asked, an instance that never saw the
 * request can list and answer it, and whoever was waiting is found through {@link onSettled} — which
 * is how a parked workflow run and a parked chat turn are started again by the same code.
 *
 * Nothing here waits. A caller that needs an answer **parks**: it writes down that it is waiting for
 * this request id and returns, and the answer brings it back.
 */

/**
 * How long a **workflow's** request waits before it is refused on the asker's behalf.
 *
 * A chat's question has no lifetime (ADR 0235). It is asked of somebody who may answer it the next
 * morning, and refusing it after ten minutes threw away the turn they came back to. Whatever else ends
 * it — an answer, Stop, the chat going — still ends it. The `ask` node keeps the lapse: a graph parked
 * on a person is a run nobody is watching, and its history should say it was not answered.
 */
const workflowLifetimeMs = 10 * 60 * 1000;

export interface ApprovalOutcome {
    approved: boolean;
    /** What to tell the model. A refusal is an outcome, not an exception (ADR 0035). */
    reason: string;
    /** True when the person also said "stop asking about this here". */
    sticky: boolean;
}

export interface AskOptions {
    userId: string;
    /** Null for a caller with no conversation — a workflow node. */
    chatId: string | null;
    /**
     * The id to give the request. A caller has to write down what it is waiting for *before* the
     * answer arrives, which may be an hour later and in another process.
     */
    id?: string;
    tool: string;
    risk: Risk;
    question: string;
    args: Record<string, unknown>;
    /** Whether yes also covers what goes inside what this call makes (ADR 0035). */
    grantsContents?: boolean;
}

/** Told about every answer, so whoever parked on this request can be started again. */
export type ApprovalResumer = (approval: AgentApprovalRow, outcome: ApprovalOutcome) => Promise<void>;

/**
 * Told about a request the moment it is new, or the moment it is no longer pending however that
 * happened — answered, withdrawn or lapsed. What a workflow trigger and the notifications it made hang
 * on (ADR 0235).
 */
export type ApprovalListener = (approval: AgentApprovalRow) => Promise<void>;

/** The approval rows: asking, answering, outstanding requests, sticky grants and what a chat owns. See the file comment. */
export class ApprovalService {
    constructor(
        private readonly db: Database,
        private readonly log: Logger
    ) {}

    /**
     * Set by the composition root to whatever carries a frame to the user's sockets. A function
     * rather than an injected hub, so this service stays usable in a test with no WebSocket in sight
     * — and so a workflow runner can deliver its approvals through the notification centre instead
     * without this file learning that either exists.
     */
    onRequested: (userId: string, request: ApprovalRequest) => void = () => {};
    onAnswered: (userId: string, requestId: string, outcome: ApprovalAnswer | "expired") => void = () => {};

    private readonly resumers: ApprovalResumer[] = [];
    private readonly askedListeners: ApprovalListener[] = [];
    private readonly closedListeners: ApprovalListener[] = [];

    /**
     * Registers something that may be parked on an approval.
     *
     * Every resumer is told about every answer and decides for itself whether the request is one of
     * its own — a lookup by `awaiting_approval_id`, which is a column both parkers already have. That
     * is cheaper than a `source` on the request and it cannot get out of step with reality.
     */
    onSettled(resumer: ApprovalResumer): void {
        this.resumers.push(resumer);
    }

    /**
     * Registers something told about every request that is new: written now, not a repeat of an id
     * that already had a row. Once per id, so a trigger fired from here fires once per question.
     */
    onAsked(listener: ApprovalListener): void {
        this.askedListeners.push(listener);
    }

    /**
     * Registers something told about every request that stops being pending — answered, withdrawn or
     * lapsed. Unlike {@link onSettled} it hears a withdrawal, which has nobody to resume.
     */
    onClosed(listener: ApprovalListener): void {
        this.closedListeners.push(listener);
    }

    /** Whether this person still has a question waiting in this conversation. */
    async waiting(userId: string, chatId: string): Promise<boolean> {
        const [row] = await this.db
            .select({ id: agentApprovals.id })
            .from(agentApprovals)
            .where(
                and(
                    eq(agentApprovals.userId, userId),
                    eq(agentApprovals.chatId, chatId),
                    eq(agentApprovals.state, "pending")
                )
            )
            .limit(1);
        return row !== undefined;
    }

    /**
     * Whether this person has already told this conversation to stop asking them about this operation.
     *
     * Only ever written for `write` (see {@link answer}), so a `confirm` operation asking this
     * question always gets `false` — but it is asked anyway rather than skipped, because the class is
     * the caller's business and "which classes may be stickied" should have one implementation.
     *
     * **Per person, not per chat** (security review 2026-12-14 M13). In a shared chat a grant one
     * person gave waved the same operation in everybody's turns — so somebody else's "stop asking"
     * was enough for an edit to run unasked in yours.
     */
    async granted(chatId: string | null, userId: string, tool: string): Promise<boolean> {
        if (!chatId) {
            return false;
        }
        const [row] = await this.db
            .select({ tool: agentGrants.tool })
            .from(agentGrants)
            .where(and(eq(agentGrants.chatId, chatId), eq(agentGrants.grantedBy, userId), eq(agentGrants.tool, tool)))
            .limit(1);
        return row !== undefined;
    }

    /**
     * What the assistant has made in this conversation, and may therefore go on filling (ADR 0035).
     *
     * Beside {@link granted} because they are the same kind of fact from two directions: that one is
     * "you said stop asking about this **operation** here", this one is "you said yes to this
     * **thing** existing". Neither can be written for a `confirm` call, and both are per chat **and
     * per person** (security review 2026-12-14 M13): somebody else's yes in a shared chat is not
     * yours, and what their turns made is not something you agreed to fill.
     */
    async ownedIn(chatId: string | null, userId: string): Promise<string[]> {
        if (!chatId) {
            return [];
        }
        const rows = await this.db
            .select({ containerId: agentOwned.containerId })
            .from(agentOwned)
            .where(and(eq(agentOwned.chatId, chatId), eq(agentOwned.userId, userId)));
        return rows.map((row) => row.containerId);
    }

    /**
     * Writes down what a call just made.
     *
     * `onConflictDoNothing` because the caller does not track what it has already written: it hands
     * over what the turn's `own` set holds and lets the primary key settle it, which is one statement
     * instead of a read and a diff, and correct when two instances resume the same conversation.
     */
    async recordOwned(chatId: string | null, userId: string, containerIds: readonly string[]): Promise<void> {
        if (!chatId || containerIds.length === 0) {
            return;
        }
        await this.db
            .insert(agentOwned)
            .values(containerIds.map((containerId) => ({ chatId, userId, containerId })))
            .onConflictDoNothing();
    }

    /** Asks. The row is the question; the caller parks on the id this answers with. */
    async request(options: AskOptions): Promise<ApprovalRequest> {
        const id = options.id ?? uuidv7();
        const expiresAt = options.chatId ? null : new Date(Date.now() + workflowLifetimeMs);
        const [inserted] = await this.db
            .insert(agentApprovals)
            .values({
                id,
                userId: options.userId,
                chatId: options.chatId,
                tool: options.tool,
                risk: options.risk,
                question: options.question,
                args: options.args,
                grantsContents: options.grantsContents ?? false,
                expiresAt
            })
            .onConflictDoNothing()
            .returning();
        const request = describe({
            id,
            chatId: options.chatId,
            tool: options.tool,
            risk: options.risk,
            question: options.question,
            args: options.args,
            grantsContents: options.grantsContents ?? false,
            expiresAt
        });
        this.onRequested(options.userId, request);
        if (inserted) {
            await this.tell(this.askedListeners, inserted);
        }
        return request;
    }

    /** What is still waiting, for a client that has just reconnected into a parked turn. */
    async outstanding(userId: string): Promise<ApprovalRequest[]> {
        const rows = await this.db
            .select()
            .from(agentApprovals)
            .where(
                and(
                    eq(agentApprovals.userId, userId),
                    eq(agentApprovals.state, "pending"),
                    // A chat's question has no expiry and is outstanding until it is answered.
                    or(isNull(agentApprovals.expiresAt), gt(agentApprovals.expiresAt, new Date()))
                )
            );
        return rows.map((row) => describe(row));
    }

    /** How a parked caller learns what it was told, on the round that resumes it. */
    async outcomeOf(requestId: string): Promise<ApprovalOutcome | undefined> {
        const [row] = await this.db.select().from(agentApprovals).where(eq(agentApprovals.id, requestId)).limit(1);
        if (!row || row.state === "pending") {
            return undefined;
        }
        return outcomeFor(row);
    }

    /**
     * Answers a request, from whichever window the person is in.
     *
     * The user id is checked rather than trusted: these ids travel to every socket of one account, and
     * an id from somebody else's account must not resolve to anything at all. Unknown ids are silently
     * ignored — a request that has already been answered or has lapsed is the ordinary case for a
     * second window, not an error to report.
     */
    async answer(userId: string, requestId: string, answer: ApprovalAnswer): Promise<void> {
        if (!approvalAnswers.includes(answer)) {
            return;
        }
        const approved = answer === "approve" || answer === "approveAlways";
        const [row] = await this.db
            .update(agentApprovals)
            .set({
                state: approved ? "approved" : "declined",
                sticky: answer === "approveAlways",
                answeredAt: new Date(),
                updatedAt: new Date()
            })
            .where(
                and(
                    eq(agentApprovals.id, requestId),
                    eq(agentApprovals.userId, userId),
                    // The whole of "the first answer wins": a second window's UPDATE matches nothing.
                    eq(agentApprovals.state, "pending")
                )
            )
            .returning();
        if (!row) {
            return;
        }

        if (answer === "approveAlways" && row.risk === "write" && row.chatId) {
            await this.db
                .insert(agentGrants)
                .values({ chatId: row.chatId, tool: row.tool, grantedBy: userId })
                .onConflictDoNothing();
            this.log.info({ chatId: row.chatId, tool: row.tool }, "a person stopped a chat asking about an operation");
        }

        this.onAnswered(userId, requestId, answer);
        await this.resume(row, outcomeFor(row));
        await this.tell(this.closedListeners, row);
    }

    /**
     * Takes a question back, because whatever asked it is no longer waiting for the answer.
     *
     * A stopped turn is the case: it parked, somebody pressed Stop, and the question on screen now
     * belongs to nothing. Leaving it would ask a person to decide something that cannot happen —
     * which is worse than not asking, because they would reasonably expect their answer to matter.
     * No resumer is told: there is nothing to resume.
     */
    async withdraw(requestId: string): Promise<void> {
        const [row] = await this.db
            .update(agentApprovals)
            .set({ state: "expired", answeredAt: new Date(), updatedAt: new Date() })
            .where(and(eq(agentApprovals.id, requestId), eq(agentApprovals.state, "pending")))
            .returning();
        if (row) {
            this.onAnswered(row.userId, row.id, "expired");
            await this.tell(this.closedListeners, row);
        }
    }

    /**
     * Refuses every workflow question that has been waiting too long.
     *
     * Ten minutes, and then it comes back as a rejection with a different sentence; the run that was
     * parked on it is started again and its history says nobody answered. A chat's question has no
     * `expires_at` and is never reached here (ADR 0235): the person it was put to answers it when they
     * come back, and Stop is how they say they will not.
     *
     * Called from the heartbeat rather than from a per-request timer: a timer dies with the process,
     * and the request no longer does.
     */
    async sweep(now = new Date()): Promise<number> {
        const expired = await this.db
            .update(agentApprovals)
            .set({ state: "expired", answeredAt: now, updatedAt: now })
            .where(and(eq(agentApprovals.state, "pending"), lte(agentApprovals.expiresAt, now)))
            .returning();
        for (const row of expired) {
            this.onAnswered(row.userId, row.id, "expired");
            await this.resume(row, outcomeFor(row));
            await this.tell(this.closedListeners, row);
        }
        return expired.length;
    }

    /** Hands a row to each listener; one that throws is logged and does not stop the others. */
    private async tell(listeners: readonly ApprovalListener[], row: AgentApprovalRow): Promise<void> {
        for (const listener of listeners) {
            try {
                await listener(row);
            } catch (error) {
                this.log.error({ err: error, approvalId: row.id }, "an approval listener failed");
            }
        }
    }

    private async resume(row: AgentApprovalRow, outcome: ApprovalOutcome): Promise<void> {
        for (const resumer of this.resumers) {
            try {
                await resumer(row, outcome);
            } catch (error) {
                this.log.error({ err: error, approvalId: row.id }, "an approval could not be delivered");
            }
        }
    }
}

/** The row as the client sees it. `stickable` is derived, because it is a property of the class. */
function describe(row: {
    id: string;
    chatId: string | null;
    tool: string;
    risk: string;
    question: string;
    args: Record<string, unknown>;
    grantsContents: boolean;
    expiresAt: Date | null;
}): ApprovalRequest {
    return {
        id: row.id,
        chatId: row.chatId,
        tool: row.tool,
        risk: row.risk as Risk,
        question: row.question,
        args: row.args,
        grantsContents: row.grantsContents,
        // The one place the two classes differ in what the person is offered. A "stop asking" that
        // reached a `confirm` operation would erase the class in a single click.
        stickable: row.risk === "write",
        expiresAt: row.expiresAt?.toISOString() ?? null
    };
}

/**
 * What the model is told, from the row.
 *
 * A refusal is an **outcome**, not an exception (ADR 0035): the model asked for something the person
 * said no to, and the useful thing is to tell it so and let it do something else. An expiry says so
 * in different words, because "nobody answered" and "somebody said no" are different facts and a
 * model that confuses them apologises for the wrong thing.
 */
function outcomeFor(row: AgentApprovalRow): ApprovalOutcome {
    switch (row.state) {
        case "approved":
            return { approved: true, reason: "", sticky: row.sticky };
        case "declined":
            return {
                approved: false,
                reason:
                    "The user declined this. Do not try it again in another form — say what you would " +
                    "have done and carry on with the rest.",
                sticky: false
            };
        default:
            return {
                approved: false,
                reason: `Nobody answered the request to run ${row.tool}, so it was not run. Say what is still waiting.`,
                sticky: false
            };
    }
}
