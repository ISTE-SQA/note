import type {
    AgentEvent,
    ApprovalAnswer,
    ApprovalRequest,
    ClientAgentApprove,
    ClientAgentSend,
    ClientAgentSteer
} from "@note/protocol";
import { randomUUID } from "node:crypto";
import type { ApprovalService } from "../agent/approvals.js";
import type { AgentTurns } from "../agent/turns.js";
import { AppError } from "../http/errors.js";
import type { Logger } from "../logger.js";
import type { Bus } from "./bus.js";
import type { Connection, ConnectionRegistry } from "./gateway.js";

/**
 * The `agent` channel: a turn in flight.
 *
 * Everything here is **ephemeral by design**. Tokens, thinking and tool progress are what a running
 * turn looks like; the node that lands in the transcript is what it *is*, and that goes through REST
 * like every other read. So this hub has no persistence and no replay: a reconnecting client re-reads
 * the transcript rather than resuming a stream it was in the middle of.
 *
 * What it no longer has is the turn itself. Since ADR 0009 a turn is a **job** with a row behind it
 * (`agent/turns.ts`), so this is a doorway on both sides: frames in become calls on that service, and
 * its events come back out — from this process or, over the bus, from whichever instance is actually
 * carrying the work.
 *
 * Events go to **every socket of the same user**, not only the one that asked. Two windows on the
 * same chat is a normal thing to have open, and the second one showing a frozen conversation until
 * the next reload would be a bug people would report as "the agent stopped".
 *
 * One turn per **chat** (ADR 0009), which is where the reason for the rule always was: two turns in
 * one conversation would arrive into a shape neither was built from. Two chats are two conversations,
 * and a long research turn in one no longer stops a quick question in another.
 */
export class AgentHub {
    /** The bus topic a turn's events travel on, so an instance with the sockets can show them. */
    private static readonly topic = "agent";

    constructor(
        private readonly registry: ConnectionRegistry,
        private readonly turns: AgentTurns,
        private readonly approvals: ApprovalService,
        private readonly bus: Bus,
        private readonly log: Logger
    ) {
        // The services know nothing about sockets and the sockets know nothing about waiting; they
        // meet here, which is the same wiring every other cross-cutting announcement in this server
        // uses.
        approvals.onRequested = (userId, request) => {
            this.announce(userId, request);
            this.bus.publish(AgentHub.topic, { what: "approvalRequested", userId, request });
        };
        approvals.onAnswered = (userId, requestId, outcome) => {
            this.settled(userId, requestId, outcome);
            this.bus.publish(AgentHub.topic, { what: "approvalAnswered", userId, requestId, outcome });
        };
        turns.onEvent = (userId, chatId, nodeId, event) => {
            this.broadcast(userId, chatId, nodeId, event);
            this.bus.publish(AgentHub.topic, { what: "agentEvent", userId, chatId, nodeId, event });
        };
        this.bus.subscribe((message) => {
            if (message.topic !== AgentHub.topic) {
                return;
            }
            const header = message.header as Record<string, unknown>;
            switch (header.what) {
                case "agentEvent":
                    this.broadcast(
                        String(header.userId),
                        String(header.chatId),
                        String(header.nodeId),
                        header.event as AgentEvent
                    );
                    return;
                case "approvalRequested":
                    this.announce(String(header.userId), header.request as ApprovalRequest);
                    return;
                case "approvalAnswered":
                    this.settled(
                        String(header.userId),
                        String(header.requestId),
                        header.outcome as ApprovalAnswer | "expired"
                    );
                    return;
            }
        });
    }

    send(connection: Connection, message: ClientAgentSend): Promise<void> {
        return this.startTurn(
            connection,
            (userId) =>
                this.turns.send({
                    userId,
                    chatId: message.chatId,
                    userNodeId: message.userNodeId,
                    agentNodeId: message.agentNodeId,
                    parentId: message.parentId,
                    text: message.text,
                    model: message.model,
                    context: message.context
                }),
            message.chatId,
            "The agent could not start this turn",
            "an agent turn could not start"
        );
    }

    /**
     * Something written while a turn runs (see `AgentTurns.steer`), which starts a turn of its own
     * when the one it was meant for has already settled.
     */
    steer(connection: Connection, message: ClientAgentSteer): Promise<void> {
        return this.startTurn(
            connection,
            (userId) =>
                this.turns.steer({
                    userId,
                    chatId: message.chatId,
                    userNodeId: message.id,
                    agentNodeId: randomUUID(),
                    parentId: message.parentId,
                    text: message.text,
                    model: message.model,
                    context: message.context
                }),
            message.chatId,
            "The agent could not take this message",
            "a message for a running turn was refused"
        );
    }

    /**
     * Runs `start` for the connection's person, unless the session may only read. A turn that never
     * starts is answered with an `agent_failed` frame — the `AppError`'s message, or `fallback` — and
     * logged as `logLine`.
     */
    private async startTurn(
        connection: Connection,
        start: (userId: string) => Promise<void>,
        chatId: string,
        fallback: string,
        logLine: string
    ): Promise<void> {
        if (connection.principal.scope) {
            // A render token photographs one container. Letting it start a conversation would make the
            // one credential that runs untrusted plugin code also the one that can write and create.
            this.fail(connection, "This session may only read");
            return;
        }
        try {
            await start(connection.principal.userId);
        } catch (error) {
            // Everything the turn itself can fail at is reported as an `error` event with a stored
            // node. What reaches here is the turn never starting — a permission refusal, an unknown
            // chat, a duplicate node id, a turn already running in this chat — which has no node to
            // attach itself to.
            const detail = error instanceof AppError ? error.message : fallback;
            this.log.warn({ err: error, chatId }, logLine);
            this.fail(connection, detail);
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

    /** What a client that reconnected into a parked turn has to be told before it can render it. */
    async outstanding(userId: string): Promise<ApprovalRequest[]> {
        return this.approvals.outstanding(userId);
    }

    async abort(connection: Connection, chatId: string): Promise<void> {
        await this.turns.abort(connection.principal.userId, chatId);
    }

    /** "Answer now": the running turn finishes from what it has instead of taking another round. */
    async finalize(connection: Connection, chatId: string): Promise<void> {
        await this.turns.finalize(connection.principal.userId, chatId);
    }

    /**
     * A socket closing no longer stops anything.
     *
     * It used to abort the turn and refuse every question the person had outstanding, because both
     * were held in this process and a promise nobody would resolve was a leak. Since ADR 0009 the
     * turn is a job and the question is a row: closing the last window of a conversation that is
     * halfway through an answer should leave the answer to finish, and the question to be there when
     * somebody comes back. A chat's question then waits for its answer however long that takes
     * (ADR 0235); Stop is what ends one nobody will answer.
     */
    detach(): void {}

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
