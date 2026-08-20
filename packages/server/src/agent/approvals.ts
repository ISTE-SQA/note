import { approvalAnswers, type ApprovalAnswer, type ApprovalRequest, type Risk } from "@note/protocol";
import { and, eq } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Database } from "../db/index.js";
import { agentGrants } from "../db/schema.js";
import type { Logger } from "../logger.js";

/**
 * Stopping on a person, and waiting for them (ADR 0035; ADR 0037 item 6).
 *
 * A turn used to be a pure function of the conversation: it started, it ran, it settled. This is what
 * breaks that, on purpose — a `confirm` operation blocks until somebody answers — and the shape of
 * the break is the part worth being careful about.
 *
 * **An approval is addressed to a person, not to a chat.** That is the decision ADR 0037 flagged as
 * expensive to undo, and it is why this service is keyed by `userId` and why `chatId` is optional on
 * every request. A workflow running on a timer at three in the morning has no composer to ask in and
 * still has to be able to stop; building this chat-shaped would have meant rewriting the client half
 * as well as the server half to generalise it later.
 *
 * **Every socket of the user sees it, and the first answer wins.** Somebody with two windows open
 * must be able to answer in the one they are looking at, and a request that only reached the window
 * that started the turn would look like a hang everywhere else.
 *
 * **An unanswered request is refused, not left hanging.** Ten minutes, and then it comes back as a
 * rejection with a different sentence. A turn does not survive a restart either way (ADR 0009); this
 * is the same limit, made legible instead of arriving as a socket that goes quiet.
 */

/** How long a request waits before it is refused on the asker's behalf. */
const lifetimeMs = 10 * 60 * 1000;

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
     * The id to give the request, for a caller that has to write it down before it is answered.
     *
     * A workflow run parks in the database and lets go of its worker (ADR 0037), so the row has to
     * name the request it is waiting on — and it has to name it *before* `ask` resolves, which is an
     * hour later. Omitted by the chat, which holds the promise and never needs to find it again.
     */
    id?: string;
    tool: string;
    risk: Risk;
    question: string;
    args: Record<string, unknown>;
}

interface Pending {
    request: ApprovalRequest;
    settle(answer: ApprovalAnswer | "expired"): void;
    timer: NodeJS.Timeout;
}

export class ApprovalService {
    private readonly pending = new Map<string, Pending>();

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

    /**
     * Whether this conversation has already been told to stop asking about this operation.
     *
     * Only ever written for `write` (see {@link answer}), so a `confirm` operation asking this
     * question always gets `false` — but it is asked anyway rather than skipped, because the class is
     * the caller's business and "which classes may be stickied" should have one implementation.
     */
    async granted(chatId: string | null, tool: string): Promise<boolean> {
        if (!chatId) {
            return false;
        }
        const [row] = await this.db
            .select({ tool: agentGrants.tool })
            .from(agentGrants)
            .where(and(eq(agentGrants.chatId, chatId), eq(agentGrants.tool, tool)))
            .limit(1);
        return row !== undefined;
    }

    /** What is still waiting, for a client that has just reconnected into a blocked turn. */
    outstanding(userId: string): ApprovalRequest[] {
        return [...this.pending.values()]
            .filter((entry) => entry.request.id && this.owners.get(entry.request.id) === userId)
            .map((entry) => entry.request);
    }

    private readonly owners = new Map<string, string>();

    async ask(options: AskOptions): Promise<ApprovalOutcome> {
        const request: ApprovalRequest = {
            id: options.id ?? uuidv7(),
            chatId: options.chatId,
            tool: options.tool,
            risk: options.risk,
            question: options.question,
            args: options.args,
            // The one place the two classes differ in what the person is offered. A "stop asking"
            // that reached a `confirm` operation would erase the class in a single click.
            stickable: options.risk === "write",
            expiresAt: new Date(Date.now() + lifetimeMs).toISOString()
        };

        return new Promise<ApprovalOutcome>((resolve) => {
            let settled = false;
            const settle = (answer: ApprovalAnswer | "expired"): void => {
                if (settled) {
                    // First answer wins. A second window answering after the first is not an error
                    // and must not be reported as one — both people pressed a button in good faith.
                    return;
                }
                settled = true;
                clearTimeout(timer);
                this.pending.delete(request.id);
                this.owners.delete(request.id);
                this.onAnswered(options.userId, request.id, answer);
                resolve(outcomeOf(answer, options.tool));
            };

            const timer = setTimeout(() => settle("expired"), lifetimeMs);
            // Node keeps the process alive for a pending timer, and a ten-minute one would hold a
            // shutdown open behind a question nobody is going to answer.
            timer.unref?.();

            this.pending.set(request.id, { request, settle, timer });
            this.owners.set(request.id, options.userId);
            this.onRequested(options.userId, request);
        });
    }

    /**
     * Answers a request, from whichever window the person is in.
     *
     * The user id is checked rather than trusted: these ids travel to every socket of one account,
     * and an id from somebody else's account must not resolve to anything at all. Unknown ids are
     * silently ignored — a request that has already been answered or has lapsed is the ordinary case
     * for a second window, not an error to report.
     */
    async answer(userId: string, requestId: string, answer: ApprovalAnswer): Promise<void> {
        if (!approvalAnswers.includes(answer)) {
            return;
        }
        const entry = this.pending.get(requestId);
        if (!entry || this.owners.get(requestId) !== userId) {
            return;
        }
        if (answer === "approveAlways" && entry.request.stickable && entry.request.chatId) {
            await this.db
                .insert(agentGrants)
                .values({ chatId: entry.request.chatId, tool: entry.request.tool, grantedBy: userId })
                .onConflictDoNothing();
            this.log.info(
                { chatId: entry.request.chatId, tool: entry.request.tool },
                "a chat stopped asking about an operation"
            );
        }
        entry.settle(answer);
    }

    /**
     * Refuses everything a user has outstanding. Called when their last socket closes with a turn in
     * flight: the turn is being aborted anyway, and a promise nobody will resolve is a leak.
     */
    abandon(userId: string): void {
        for (const [id, owner] of this.owners) {
            if (owner === userId) {
                this.pending.get(id)?.settle("expired");
            }
        }
    }
}

function outcomeOf(answer: ApprovalAnswer | "expired", tool: string): ApprovalOutcome {
    switch (answer) {
        case "approve":
            return { approved: true, reason: "", sticky: false };
        case "approveAlways":
            return { approved: true, reason: "", sticky: true };
        case "reject":
            return {
                approved: false,
                reason:
                    "The user declined this. Do not try it again in another form — say what you would " +
                    "have done and carry on with the rest.",
                sticky: false
            };
        case "expired":
            return {
                approved: false,
                reason: `Nobody answered the request to run ${tool}, so it was not run. Say what is still waiting.`,
                sticky: false
            };
    }
}
