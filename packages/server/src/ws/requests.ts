import { createHash } from "node:crypto";
import { isSocketRead, type ClientRequest, type ServerMessage } from "@note/protocol";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { z } from "zod";
import type { AuthPrincipal } from "../auth/principal.js";
import { answerFor } from "../http/error-handler.js";
import { matchesEtag } from "../http/etag.js";
import { operations, type Answer } from "../http/operations.js";
import { pingsOf } from "./pacing.js";

/**
 * Container operations over the socket (ADR 0138) — the frame plumbing. What each operation *does* is
 * `http/operations.ts`, which the HTTP routes call too.
 *
 * ### Why the socket carries them
 *
 * A browser holds one connection that carries everything the server says — rows, documents, presence,
 * notifications, the assistant. With the container operations on it as well, a tab has one
 * transport, one credential and one answer to "is there a server", and nothing a person does to a
 * container goes through `fetch`.
 *
 * ### The invariant this file exists to keep
 *
 * **An `error` frame means nothing ran. A `response` frame means it ran** — whatever status it
 * carries, a refusal included. Every check below happens before `run` is called, and `run` is the only
 * thing that touches state, so the two are genuinely exclusive rather than nearly so. A client may
 * therefore send again a write whose answer was an `error`, and must not send again one whose answer
 * never came.
 *
 * ### What is the transport's own, and so lives here
 *
 * - **The budget.** One per account, per minute, with HTTP's sizes and HTTP's split: reads spend
 *   `API_READ_RATE_LIMIT`, everything else `API_RATE_LIMIT`. Per account rather than per connection,
 *   because an account may hold many sockets (a tab each) and the person is the same.
 * - **The render token's narrowing** (ADR 0006), which HTTP enforces in `auth/plugin.ts` from the URL:
 *   a scoped session reads, and reads only the one container it was minted for.
 * - **Entity tags** (ADR 0216): a read's answer carries one, and `ifNoneMatch` naming it is answered
 *   `304` with no body.
 * - **The response schema.** A successful answer is encoded through the route's own schema, which is
 *   what `fastify-type-provider-zod` does for HTTP, so a field the schema drops is dropped here too.
 * - **Pieces.** A large answer goes in pieces, paced by the peer's acknowledgement, so that a live
 *   frame never waits behind more than {@link window} of them.
 */

/** How many calls one socket may have open at once. Beyond it the answer is `busy`, not a queue. */
const inFlightLimit = 64;

/**
 * How much JSON one frame carries before an answer is sent in pieces.
 *
 * A frame is atomic: whatever is queued behind it — an edit somebody is typing, a presence update —
 * waits for all of it. 64 KiB is a listing of a couple of hundred rows, so ordinary answers are one
 * frame and only the large batches are cut.
 */
const pieceChars = 64 * 1024;

/**
 * How many pieces may be in flight before the next waits for the peer to have read the first.
 *
 * The bound ADR 0137 found for the container push, applied to answers: what can sit ahead of a live
 * frame is `window × pieceChars` (256 KiB) rather than a whole answer. A peer's acknowledgement is a
 * WebSocket pong carrying a ping's random payload (`pacing.ts`), which it can only send once it has
 * read everything before it.
 */
const window = 4;

/** How long a piece waits for an acknowledgement before carrying on; a slow peer still gets its answer. */
const ackTimeoutMs = 10_000;

const windowMs = 60_000;

export interface RequestSink {
    readonly socket: WebSocket;
    send(message: ServerMessage): void;
}

export interface Budget {
    readsPerMinute: number;
    writesPerMinute: number;
}

/**
 * The per-account counters, on this instance. A fixed window rather than a rolling one: the same shape
 * `@fastify/rate-limit` uses for HTTP.
 *
 * Per instance, which at more than one replica lets an account whose tabs land on two instances spend
 * twice. That is the same bound HTTP has behind a load balancer with a local store, and both would be
 * fixed the same way — one shared store — if it ever mattered.
 */
class Spending {
    private readonly byAccount = new Map<string, { startedAt: number; reads: number; writes: number }>();

    spend(userId: string, read: boolean, budget: Budget): boolean {
        const now = Date.now();
        if (this.byAccount.size > 10_000) {
            for (const [key, entry] of this.byAccount) {
                if (now - entry.startedAt >= windowMs) {
                    this.byAccount.delete(key);
                }
            }
        }
        let entry = this.byAccount.get(userId);
        if (!entry || now - entry.startedAt >= windowMs) {
            entry = { startedAt: now, reads: 0, writes: 0 };
            this.byAccount.set(userId, entry);
        }
        if (read) {
            entry.reads += 1;
            return entry.reads <= budget.readsPerMinute;
        }
        entry.writes += 1;
        return entry.writes <= budget.writesPerMinute;
    }
}

const spendingByApp = new WeakMap<FastifyInstance, Spending>();

function spendingOf(app: FastifyInstance): Spending {
    let spending = spendingByApp.get(app);
    if (!spending) {
        spending = new Spending();
        spendingByApp.set(app, spending);
    }
    return spending;
}

const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** The weak entity tag HTTP gives the same JSON (`http/transport.ts`). */
function etagOf(text: string): string {
    return `W/"${createHash("sha1").update(text).digest("base64url")}"`;
}

export class SocketRequests {
    /**
     * Ids whose caller has gone.
     *
     * Checked after the work rather than during it: nothing here can abort an operation in progress,
     * and Fastify does not abort a handler whose client has gone either. So this drops the *answer*,
     * and a write that had already committed stays committed — which is what the protocol's `cancel`
     * frame says it means.
     */
    private readonly cancelled = new Set<string>();
    private inFlight = 0;

    constructor(
        private readonly app: FastifyInstance,
        private readonly sink: RequestSink,
        /**
         * The connection's credential, read per call rather than captured.
         *
         * The HTTP path verifies a token on every request; this one authenticated at hello and holds
         * a principal, so the expiry has to be checked here or a socket would keep working for up to
         * one heartbeat after its token lapsed — a window the identical HTTP call does not have.
         * `reauth` replaces the principal in place and is refused for a different account, so reading
         * it late is reading the current one.
         */
        private readonly principal: () => AuthPrincipal,
        private readonly log: FastifyBaseLogger,
        private readonly budget: Budget = {
            readsPerMinute: app.config.API_READ_RATE_LIMIT,
            writesPerMinute: app.config.API_RATE_LIMIT
        }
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
        const entry = operations[message.op];
        const read = isSocketRead(message.op);
        const startedAt = performance.now();

        if (this.inFlight >= inFlightLimit) {
            this.refuse(message.id, "busy", "Too many calls are already open on this connection");
            return;
        }
        const who = this.principal();
        if (who.expiresAt && Date.now() >= who.expiresAt) {
            // The heartbeat closes this socket within thirty seconds; until it does, this is the
            // check the HTTP path makes on every request and this one would otherwise skip.
            this.refuse(message.id, "unauthorized", "This connection's credential has expired");
            return;
        }
        if (!this.withinScope(who, message, read)) {
            this.refuse(message.id, "forbidden", "This session is scoped to a single container");
            return;
        }
        if (!spendingOf(this.app).spend(who.userId, read, this.budget)) {
            this.refuse(message.id, "rate_limited", "Too many requests on this account");
            return;
        }

        // The route's own schemas, so this is the same refusal the HTTP call gets — and it is an
        // `error` rather than a 400 `response` because nothing ran.
        const params = this.parse(entry.params, message.params ?? {});
        const query = this.parse(entry.query, message.query ?? {});
        const body = this.parse(entry.body, message.body);
        if (!params.ok || !query.ok || !body.ok) {
            this.refuse(message.id, "bad_request", "Request validation failed");
            return;
        }

        this.inFlight += 1;
        let answer: Answer;
        try {
            answer = await entry.run(this.app, who.userId, {
                params: params.value,
                query: query.value,
                body: body.value,
                idempotencyKey: message.idempotencyKey
            });
            answer = this.encode(message, answer);
        } catch (error) {
            /*
             * **A `response`, not an `error`** — and this is the subtle half of the invariant above.
             * The operation was dispatched; it refused, or it broke. Either way the client must not
             * try a write again, and the way to say so is to answer it. `answerFor` is the HTTP error
             * handler's own mapping, so the status and code are the ones the identical call would have
             * produced.
             */
            answer = answerFor(error);
            if (answer.status >= 500) {
                this.log.error({ err: error, op: message.op }, "a socket request failed");
            }
        } finally {
            this.inFlight -= 1;
        }

        try {
            if (this.cancelled.delete(message.id)) {
                return;
            }
            await this.answer(message, answer, read);
        } finally {
            this.cancelled.delete(message.id);
            // The line Fastify writes for every request, so a socket call shows up where an HTTP one
            // did — in the same log, with a status and a time.
            this.log.info(
                {
                    op: message.op,
                    statusCode: answer.status,
                    responseTime: Math.round((performance.now() - startedAt) * 10) / 10,
                    userId: who.userId
                },
                "socket request completed"
            );
        }
    }

    /**
     * Whether a scoped session (a render token, ADR 0006) may ask this.
     *
     * The HTTP rule (`auth/plugin.ts`) restated for a frame, which is easier to state because the ids
     * are not hidden in a URL: **reads only**, and every id the operation names — in its parameters
     * or its query — must be the scoped container. An operation that names no container answers about
     * something else (the roots, the trash, the shares) and is refused, as HTTP refuses an id-less
     * route that is not instance metadata.
     */
    private withinScope(who: AuthPrincipal, message: ClientRequest, read: boolean): boolean {
        const scope = who.scope?.containerId.toLowerCase();
        if (!scope) {
            return true;
        }
        if (!read) {
            return false;
        }
        const named = [...Object.values(message.params ?? {}), ...Object.values(message.query ?? {})].flatMap(
            (value) => value.match(uuidPattern) ?? []
        );
        return named.length > 0 && named.every((id) => id.toLowerCase() === scope);
    }

    private parse(schema: z.ZodType | undefined, value: unknown): { ok: true; value: unknown } | { ok: false } {
        if (!schema) {
            return { ok: true, value: undefined };
        }
        const parsed = schema.safeParse(value);
        return parsed.success ? { ok: true, value: parsed.data } : { ok: false };
    }

    /**
     * Through the route's response schema, as HTTP serialises it. A body the schema cannot encode is a
     * 500 on HTTP (`ResponseSerializationError`) and a 500 here, logged the same way.
     */
    private encode(message: ClientRequest, answer: Answer): Answer {
        const schema = operations[message.op].responses[answer.status];
        if (!schema || answer.body === undefined) {
            return answer;
        }
        const encoded = z.safeEncode(schema, answer.body);
        if (!encoded.success) {
            this.log.error({ err: encoded.error, op: message.op }, "a socket answer did not match its schema");
            return answerFor(new Error("response serialisation failed"));
        }
        return { status: answer.status, body: encoded.data };
    }

    private async answer(message: ClientRequest, answer: Answer, read: boolean): Promise<void> {
        const replyTo = message.id;
        if (answer.body === undefined || answer.body === null) {
            this.sink.send({ channel: "system", type: "response", replyTo, status: answer.status });
            return;
        }
        const text = JSON.stringify(answer.body);
        const etag = read && answer.status === 200 ? etagOf(text) : undefined;
        if (etag && message.ifNoneMatch && matchesEtag(message.ifNoneMatch, etag)) {
            this.sink.send({ channel: "system", type: "response", replyTo, status: 304, etag });
            return;
        }
        if (text.length <= pieceChars) {
            this.sink.send({
                channel: "system",
                type: "response",
                replyTo,
                status: answer.status,
                body: answer.body,
                ...(etag && { etag })
            });
            return;
        }

        const socket = this.sink.socket;
        const unread: Promise<void>[] = [];
        let at = 0;
        while (text.length - at > pieceChars) {
            if (unread.length >= window) {
                await unread.shift();
            }
            if (socket.readyState !== socket.OPEN) {
                return;
            }
            this.sink.send({ channel: "system", type: "responsePart", replyTo, text: text.slice(at, at + pieceChars) });
            at += pieceChars;
            unread.push(
                new Promise<void>((resolve) => {
                    const timer = setTimeout(resolve, ackTimeoutMs);
                    pingsOf(socket).send(() => {
                        clearTimeout(timer);
                        resolve();
                    });
                })
            );
        }
        this.sink.send({
            channel: "system",
            type: "response",
            replyTo,
            status: answer.status,
            text: text.slice(at),
            ...(etag && { etag })
        });
    }

    /** Says that nothing ran. The only frame type allowed to mean that. */
    private refuse(id: string, code: string, message: string): void {
        this.sink.send({ channel: "system", type: "error", code, message, replyTo: id });
    }
}
