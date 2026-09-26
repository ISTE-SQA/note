import type { ClientRequest, ServerMessage } from "@note/protocol";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { answerFor } from "../http/error-handler.js";
import { socketWrites } from "./writes.js";

/**
 * Writes over the socket (ADR 0138) — the frame plumbing. What each write *does* is `writes.ts`.
 *
 * ### Why the socket carries writes at all
 *
 * Reads stopped being requests when the client grew a store of its own (ADR 0135, 0103), which left
 * the shell holding two transports for one conversation: a socket that carries everything the server
 * says, and a fetch for everything the person does. One connection, one credential and one place
 * where "is there a server" is answered is the whole of the argument.
 *
 * ### The invariant this file exists to keep
 *
 * **An `error` frame means nothing ran. A `response` frame means it ran** — whatever status it
 * carries, a refusal included. Every check below happens before `run` is called, and `run` is the
 * only thing that touches state, so the two are genuinely exclusive rather than nearly so.
 *
 * That is not a nicety. It is what lets the client fall back to HTTP on an `error` without the
 * possibility of making the same write twice, which is the difference between one container and two.
 * The previous design could not promise it — a dispatch through the router can fail at any point —
 * so the client carried a list of "codes that mean it did not run", agreed by comment across two
 * packages. This deletes that list.
 */

/** How many calls one socket may have open at once. Beyond it the answer is `busy`, not a queue. */
const inFlightLimit = 16;

/**
 * The socket's own write budget, per connection, per minute.
 *
 * **A second bucket of the same size as HTTP's, deliberately, and it is worth being plain about the
 * consequence:** a caller who split their writes across both transports could spend twice the
 * budget. That is bounded, visible, and the alternative was reaching into `@fastify/rate-limit`'s
 * private store to share a counter — a coupling to another package's internals in exchange for a
 * factor of two. If it ever matters, the fix is one store both consult, not a cleverer key.
 *
 * Per connection rather than per credential because a socket is one connection with one credential,
 * which makes it the tighter statement of the two for this transport.
 */
const writesPerMinute = 600;
const windowMs = 60_000;

export interface RequestSink {
    send(message: ServerMessage): void;
}

export class SocketRequests {
    /**
     * Ids whose caller has gone.
     *
     * Checked after the work rather than during it: nothing here can abort a write in progress, and
     * inventing one would mean a cancellation story the HTTP path does not have. So this drops the
     * *answer*, and a write that had already committed stays committed — which is what the protocol's
     * `cancel` frame says it means.
     */
    private readonly cancelled = new Set<string>();
    private inFlight = 0;
    private spent = 0;
    private windowStartedAt = Date.now();

    constructor(
        private readonly app: FastifyInstance,
        private readonly sink: RequestSink,
        /**
         * The connection's credential, read per call rather than captured.
         *
         * The HTTP path verifies a token on every request; this one authenticated at hello and holds
         * a principal, so the expiry has to be checked here or a socket would keep writing for up to
         * one heartbeat after its token lapsed — a window the identical HTTP call does not have.
         * `reauth` replaces the principal in place and is refused for a different account, so reading
         * it late is reading the current one.
         */
        private readonly principal: () => { userId: string; expiresAt?: number },
        private readonly log: FastifyBaseLogger
    ) {}

    cancel(id: string): void {
        // Bounded by the same number as the calls it can be about: an id for a request that never
        // existed, or that was answered a moment ago, must not accumulate on a long-lived socket.
        if (this.cancelled.size > inFlightLimit) {
            this.cancelled.clear();
        }
        this.cancelled.add(id);
    }

    /** Everything this socket was waiting on is now nobody's business. Called when it closes. */
    forget(): void {
        this.cancelled.clear();
    }

    async run(message: ClientRequest): Promise<void> {
        const write = socketWrites[message.op];

        if (this.inFlight >= inFlightLimit) {
            this.refuse(message.id, "busy", "Too many calls are already open on this connection");
            return;
        }
        if (!this.affordable()) {
            this.refuse(message.id, "rate_limited", "Too many writes on this connection");
            return;
        }
        const who = this.principal();
        if (who.expiresAt && Date.now() >= who.expiresAt) {
            // The heartbeat closes this socket within thirty seconds; until it does, this is the
            // check the HTTP path makes on every request and this one would otherwise skip.
            this.refuse(message.id, "unauthorized", "This connection's credential has expired");
            return;
        }
        if (write.needsContainer && !message.containerId) {
            this.refuse(message.id, "bad_request", `${message.op} needs a container`);
            return;
        }

        let body: unknown;
        if (write.body) {
            const parsed = write.body.safeParse(message.body);
            if (!parsed.success) {
                // The route's own schema, so this is the same refusal the HTTP call gets — and it is
                // an `error` rather than a 400 `response` because nothing ran.
                this.refuse(message.id, "bad_request", "Request validation failed");
                return;
            }
            body = parsed.data;
        }

        this.inFlight += 1;
        this.spent += 1;
        try {
            const answer = await write.run(this.app, who.userId, message.containerId ?? "", body);
            if (this.cancelled.delete(message.id)) {
                return;
            }
            this.sink.send({
                channel: "system",
                type: "response",
                replyTo: message.id,
                status: answer.status,
                ...(answer.body !== undefined && { body: answer.body })
            });
        } catch (error) {
            /*
             * **A `response`, not an `error`** — and this is the subtle half of the invariant above.
             * The write was dispatched; it refused, or it broke. Either way the client must not try
             * it again on another transport, and the way to say so is to answer it. `answerFor` is
             * the HTTP error handler's own mapping, so the status and code are the ones the identical
             * call would have produced.
             */
            const answer = answerFor(error);
            if (answer.status >= 500) {
                this.log.error({ err: error, op: message.op }, "a socket write failed");
            }
            if (this.cancelled.delete(message.id)) {
                return;
            }
            this.sink.send({
                channel: "system",
                type: "response",
                replyTo: message.id,
                status: answer.status,
                body: answer.body
            });
        } finally {
            this.inFlight -= 1;
            this.cancelled.delete(message.id);
        }
    }

    /** A fixed window rather than a rolling one: the same shape `@fastify/rate-limit` uses. */
    private affordable(): boolean {
        const now = Date.now();
        if (now - this.windowStartedAt >= windowMs) {
            this.windowStartedAt = now;
            this.spent = 0;
        }
        return this.spent < writesPerMinute;
    }

    /** Says that nothing ran. The only frame type allowed to mean that. */
    private refuse(id: string, code: string, message: string): void {
        this.sink.send({ channel: "system", type: "error", code, message, replyTo: id });
    }
}
