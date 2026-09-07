import type { ClientRequest, ServerMessage } from "@note/protocol";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";

/**
 * Writes over the socket (ADR 0138).
 *
 * ### Why the socket carries writes at all
 *
 * Reads stopped being requests when the client grew a store of its own (ADR 0135, 0137), which left
 * the shell holding two transports for one conversation: a socket that carries everything the server
 * says, and a fetch for everything the person does. One connection, one credential and one place
 * where "is there a server" is answered is the whole of the argument — a write no longer needs a
 * handshake, an `Authorization` header and a round trip through the browser's connection pool to say
 * something the socket is already in the middle of saying.
 *
 * ### It dispatches through the real stack, and that is the point
 *
 * Every frame is run with {@link FastifyInstance.inject}, so a socket write goes through the same
 * hooks, the same schema validation, the same rate limiter and the same ACL as the identical HTTP
 * call — because it *is* the identical HTTP call, with the network taken out. The alternative was a
 * dispatch table mapping frame types to service methods, which is a second copy of the routing layer
 * that would be one merge away from disagreeing with the first about who may do what. A route added
 * tomorrow is reachable here without anybody remembering to add it.
 *
 * The credential is the one the socket authenticated with, replayed as a bearer header: the token is
 * re-verified by the ordinary `authenticate` hook, so a socket whose access token has lapsed is
 * refused here exactly as it would be over HTTP, rather than trading on having said hello once.
 *
 * ### What it deliberately will not do
 *
 * - **No `GET`.** The protocol's method list settles that; see `socketRequestMethods`.
 * - **No `/api/auth/*`.** Also the protocol's, and for a reason worth repeating: those routes
 *   establish a session and read an httpOnly refresh cookie the socket does not carry.
 * - **No large answer.** A frame has to sit under the gateway's `maxPayload`, and a write that
 *   answers with a quarter of a megabyte of JSON is a read wearing a verb. It is refused rather than
 *   truncated, and the client falls back to HTTP.
 * - **No unbounded concurrency.** One socket may have {@link inFlightLimit} calls open. Beyond that
 *   the answer is `busy` rather than a queue, because a queue on a connection is a way of hiding that
 *   something is generating writes faster than the server accepts them.
 */

/** How many calls one socket may have open at once. */
const inFlightLimit = 16;

/**
 * The largest answer that may go back as a frame.
 *
 * A quarter of a megabyte against the gateway's 8 MiB `maxPayload`, and the gap is on purpose: this
 * bounds what a *write* is allowed to answer with, not what the socket can physically carry. Every
 * write route in the instance answers with one row or nothing; anything an order of magnitude past
 * that is a route being used as a read, and HTTP is where reads belong.
 */
const responseCeiling = 256 * 1024;

export interface RequestSink {
    send(message: ServerMessage): void;
}

export class SocketRequests {
    /**
     * Ids whose caller has gone.
     *
     * Checked after the work rather than during it — {@link FastifyInstance.inject} has no abort, and
     * inventing one would mean a cancellation story the HTTP path does not have. So this drops the
     * *answer*, and a write that had already committed stays committed. That is the honest shape of
     * cancelling a write and it is what the protocol's `cancel` frame says it means.
     */
    private readonly cancelled = new Set<string>();
    private inFlight = 0;

    constructor(
        private readonly app: FastifyInstance,
        private readonly sink: RequestSink,
        /** The socket's current access token — hello's, or whatever `reauth` last replaced it with. */
        private readonly credential: () => string | undefined,
        /**
         * The address the socket was opened from.
         *
         * Passed through because the rate limiter keys on `${request.ip}:${hash(token)}:${class}`
         * (`http/app.ts`), and `inject` reports loopback for everything. Without it a socket write
         * and the identical HTTP write from the same person land in two buckets, which quietly
         * doubles one account's write budget — the limit would still be there and would no longer
         * mean what it says.
         */
        private readonly address: string,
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
        if (this.inFlight >= inFlightLimit) {
            this.fail(message.id, "busy", "Too many calls are already open on this connection");
            return;
        }
        const token = this.credential();
        if (!token) {
            this.fail(message.id, "unauthorized", "This connection has no credential");
            return;
        }

        this.inFlight += 1;
        try {
            const answer = await this.app.inject({
                method: message.method,
                url: message.path,
                headers: {
                    authorization: `Bearer ${token}`,
                    ...(message.body !== undefined && { "content-type": "application/json" })
                },
                ...(message.body !== undefined && { payload: JSON.stringify(message.body) }),
                remoteAddress: this.address
            });

            if (this.cancelled.delete(message.id)) {
                return;
            }

            if (answer.statusCode === 204 || answer.body.length === 0) {
                this.sink.send({ channel: "system", type: "response", replyTo: message.id, status: answer.statusCode });
                return;
            }

            if (answer.body.length > responseCeiling) {
                this.fail(message.id, "too_large", "That route answers with too much to send as a frame");
                return;
            }

            const contentType = answer.headers["content-type"];
            if (typeof contentType !== "string" || !contentType.includes("application/json")) {
                // A route that answers with bytes — an export, a rendered file. Nothing writes that
                // way today; if one ever does, the client is told plainly rather than handed a frame
                // whose body it cannot parse.
                this.fail(message.id, "unsupported_media", "That route does not answer with JSON");
                return;
            }

            let body: unknown;
            try {
                body = JSON.parse(answer.body);
            } catch {
                this.fail(message.id, "internal", "That route answered with malformed JSON");
                return;
            }

            this.sink.send({
                channel: "system",
                type: "response",
                replyTo: message.id,
                status: answer.statusCode,
                body
            });
        } catch (error) {
            this.log.error({ err: error, path: message.path }, "a socket request failed");
            this.fail(message.id, "internal", "That call could not be completed");
        } finally {
            this.inFlight -= 1;
            this.cancelled.delete(message.id);
        }
    }

    private fail(id: string, code: string, message: string): void {
        this.sink.send({ channel: "system", type: "error", code, message, replyTo: id });
    }
}
