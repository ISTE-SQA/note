import type { AgentEvent, ApprovalAnswer, ApprovalRequest, ClientAgentApprove, ClientAgentSend } from "@note/protocol";
import type { ApprovalService } from "../agent/approvals.js";
import type { AgentRuntime } from "../agent/runtime.js";
import { AppError } from "../http/errors.js";
import type { Logger } from "../logger.js";
import type { Connection, ConnectionRegistry } from "./gateway.js";

/**
 * The `agent` channel (Note.md §4, §8.1): a turn in flight.
 *
 * Everything here is **ephemeral by design**. Tokens, thinking and tool progress are what a running
 * turn looks like; the node that lands in the transcript when it settles is what it *is*, and that
 * goes through REST like every other read. So this hub deliberately has no persistence, no replay and
 * no cross-instance fan-out: a turn belongs to the process that is running it, and a reconnecting
 * client re-reads the transcript rather than resuming a stream it was in the middle of.
 *
 * Events go to **every socket of the same user**, not only the one that asked. Two windows on the
 * same chat is a normal thing to have open, and the second one showing a frozen conversation until
 * the next reload would be a bug people would report as "the agent stopped".
 *
 * One turn per user at a time. Not a resource limit — it is what the UI means: the composer is
 * disabled while an answer is streaming, and a second turn started behind the first would arrive into
 * a conversation whose shape it was not built from.
 */
export class AgentHub {
    private readonly running = new Map<string, RunningTurn>();

    constructor(
        private readonly registry: ConnectionRegistry,
        private readonly runtime: AgentRuntime,
        private readonly approvals: ApprovalService,
        private readonly log: Logger
    ) {
        // The service knows nothing about sockets and the hub knows nothing about waiting; they meet
        // here, which is the same wiring every other cross-cutting announcement in this server uses.
        approvals.onRequested = (userId, request) => this.announce(userId, request);
        approvals.onAnswered = (userId, requestId, outcome) => this.settled(userId, requestId, outcome);
    }

    async send(connection: Connection, message: ClientAgentSend): Promise<void> {
        const userId = connection.principal.userId;
        if (connection.principal.scope) {
            // A render token photographs one container. Letting it start a conversation would make the
            // one credential that runs untrusted plugin code also the one that can write and create.
            this.fail(connection, "This session may only read");
            return;
        }
        if (this.running.has(userId)) {
            this.fail(connection, "A turn is already running");
            return;
        }

        const controller = new AbortController();
        const turn: RunningTurn = { controller, finalize: false, chatId: message.chatId };
        this.running.set(userId, turn);

        const emit = (event: AgentEvent) => {
            this.broadcast(userId, message.chatId, message.agentNodeId, event);
        };

        try {
            await this.runtime.run(
                {
                    userId,
                    chatId: message.chatId,
                    userNodeId: message.userNodeId,
                    agentNodeId: message.agentNodeId,
                    parentId: message.parentId,
                    text: message.text,
                    model: message.model,
                    context: message.context
                },
                { signal: controller.signal, finalizing: () => turn.finalize },
                emit
            );
        } catch (error) {
            // Everything the turn itself can fail at is already reported as an `error` event with a
            // stored node. What reaches here is the turn never starting — a permission refusal, an
            // unknown chat, a duplicate node id — which has no node to attach itself to.
            const detail = error instanceof AppError ? error.message : "The agent could not start this turn";
            this.log.warn({ err: error, chatId: message.chatId }, "an agent turn could not start");
            this.fail(connection, detail);
        } finally {
            this.running.delete(userId);
        }
    }

    /**
     * An answer, from whichever window the person is in. The service checks that the request belongs
     * to them and that nobody has answered it already; a second window arriving late is the ordinary
     * case, not an error, so nothing is reported back.
     */
    async approve(connection: Connection, message: ClientAgentApprove): Promise<void> {
        if (connection.principal.scope) {
            // A render token photographs one container. Answering an approval is a decision.
            return;
        }
        await this.approvals.answer(connection.principal.userId, message.requestId, message.answer);
    }

    /** What a client that reconnected into a blocked turn has to be told before it can render it. */
    outstanding(userId: string): ApprovalRequest[] {
        return this.approvals.outstanding(userId);
    }

    abort(connection: Connection): void {
        this.running.get(connection.principal.userId)?.controller.abort();
    }

    /** "Answer now": the running turn finishes from what it has instead of taking another round. */
    finalize(connection: Connection): void {
        const turn = this.running.get(connection.principal.userId);
        if (turn) {
            turn.finalize = true;
        }
    }

    /** A socket closing must not leave its turn running against nobody. */
    detach(connection: Connection): void {
        const userId = connection.principal.userId;
        if (this.registry.forUser(userId).some((other) => other !== connection)) {
            // Another window of the same person is still listening; the turn is still wanted.
            return;
        }
        this.running.get(userId)?.controller.abort();
        // The turn is going; anything it was waiting on has nobody left to answer it, and a promise
        // nobody will resolve is a leak that holds a database connection open behind it.
        this.approvals.abandon(userId);
    }

    private announce(userId: string, request: ApprovalRequest): void {
        for (const connection of this.registry.forUser(userId)) {
            connection.sendRaw({ channel: "agent", type: "approvalRequested", request });
        }
    }

    private settled(userId: string, requestId: string, outcome: ApprovalAnswer | "expired"): void {
        for (const connection of this.registry.forUser(userId)) {
            connection.sendRaw({ channel: "agent", type: "approvalAnswered", requestId, outcome });
        }
    }

    private broadcast(userId: string, chatId: string, nodeId: string, event: AgentEvent): void {
        for (const connection of this.registry.forUser(userId)) {
            connection.sendRaw({ channel: "agent", type: "agentEvent", chatId, nodeId, event });
        }
    }

    private fail(connection: Connection, message: string): void {
        connection.send({ channel: "system", type: "error", code: "agent_failed", message });
    }
}

interface RunningTurn {
    controller: AbortController;
    finalize: boolean;
    chatId: string;
}
