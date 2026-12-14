import { createHash } from "node:crypto";
import { isSocketRead, type ClientRequest, type ServerMessage, type SocketOp, type SocketRate } from "@note/protocol";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { z } from "zod";
import type { AuthPrincipal } from "../auth/principal.js";
import { answerFor } from "../http/error-handler.js";
import { matchesEtag } from "../http/etag.js";
import { operations, type Answer, type OperationInput } from "../http/operations.js";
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
 * - **Pieces, and one window for the socket.** A large answer goes in pieces, and every answer frame
 *   of any size counts against one window per socket ({@link windowChars}), paced by the peer's
 *   acknowledgement. So a live frame never waits behind more than that window of answers, however
 *   many are being answered at once — which matters since the desktop copy's walk (ADR 0103) asks
 *   a dozen batched reads at a time on the same socket as somebody's keystrokes.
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
 * How much answer text may be unacknowledged on one socket before the next frame waits.
 *
 * The bound ADR 0103 found for the container push, applied to answers: what can sit ahead of a live
 * frame is four pieces' worth (256 KiB) rather than a whole answer. A peer's acknowledgement is a
 * WebSocket pong carrying a ping's random payload (`pacing.ts`), which it can only send once it has
 * read everything before it.
 *
 * **Per socket, not per answer.** It was four pieces per answer, which bounded one answer and not
 * twelve: the desktop walk's dozen batched reads in flight could put three megabytes ahead of a
 * keystroke, and a frame under 64 KiB was not counted at all.
 */
const windowChars = 4 * pieceChars;

/**
 * An answer this small is sent at once, outside the window.
 *
 * It is what a person is waiting on — a container, a level of the tree, a refusal — and it is no
 * bigger than the live frames the window exists to protect. Queueing it behind a walk's pieces would
 * be the opposite of the point.
 */
const immediateChars = 8 * 1024;

/**
 * How much answer text one socket may hold waiting for its window before a new call is refused `busy`.
 *
 * The window paces what is *sent*; what is waiting to be sent is held here in full, body and text. The
 * in-flight cap counted only running operations, so a finished answer left its slot and kept its
 * memory, and a hundred large batched reads on a slow link were the pod's heap (security review
 * 2026-12-14, M7). The slot is now held until the answer has gone, and past this many characters
 * queued nothing new is admitted. The desktop walk's dozen batched reads fit with room; what it is
 * refused it asks again, as it does any `busy`.
 */
const queuedCharsLimit = 16 * 1024 * 1024;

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

    /** Spends one call, answering whether it was within the budget and what is left of it. */
    spend(userId: string, read: boolean, budget: Budget): { allowed: boolean; rate: SocketRate } {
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
        const limit = read ? budget.readsPerMinute : budget.writesPerMinute;
        const used = read ? (entry.reads += 1) : (entry.writes += 1);
        return {
            allowed: used <= limit,
            rate: {
                limit,
                remaining: Math.max(0, limit - used),
                resetSeconds: Math.max(0, Math.ceil((entry.startedAt + windowMs - now) / 1000))
            }
        };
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

/**
 * The operations a scoped session may ask although their params name no container — the socket's
 * `scopedMetadataRoutes` (`auth/plugin.ts`). **Empty**: every socket operation that names nothing in
 * its params reads about the account (roots, trash, shares, a page of rows after a cursor, a batch by
 * id), and HTTP refuses all of their routes to a render token. A batched read of the render's own
 * container is refused here as it is there; the shell falls back to the single-container read.
 */
const scopedIdlessOps: ReadonlySet<SocketOp> = new Set<SocketOp>();

/** The weak entity tag HTTP gives the same JSON (`http/transport.ts`). */
function etagOf(text: string): string {
    return `W/"${createHash("sha1").update(text).digest("base64url")}"`;
}

/** One socket's `request` and `cancel` frames, answered by the operations in `http/operations.ts`. */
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
    /** Answer text sent on this socket that the peer has not yet acknowledged. See {@link windowChars}. */
    private unacknowledged = 0;
    /** Answer text serialised and not yet all sent — what waits on the window. See {@link queuedCharsLimit}. */
    private queuedChars = 0;
    /** Frames waiting for room in the window, oldest first. */
    private readonly waiting: (() => void)[] = [];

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
        this.wake();
    }

    async run(message: ClientRequest): Promise<void> {
        const entry = operations[message.op];
        const read = isSocketRead(message.op);
        const startedAt = performance.now();

        const admitted = this.admit(message, read);
        if (!admitted) {
            return;
        }
        const { who, rate } = admitted;

        const input = this.input(message);
        if (!input) {
            return;
        }

        this.inFlight += 1;
        let answer: Answer;
        try {
            answer = await entry.run(this.app, who.userId, input);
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
        }

        try {
            if (this.cancelled.delete(message.id)) {
                return;
            }
            await this.answer(message, answer, read, rate);
        } finally {
            // The slot is held until the answer has gone, not only while the operation runs: a
            // finished answer waiting for the window holds its whole body (review 2026-12-14, M7).
            this.inFlight -= 1;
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
     * The refusals a call gets before anything runs: too many open, an expired credential, outside a
     * scoped session, over the rate budget. Spends the budget when it admits; answers and returns
     * undefined when it refuses.
     */
    private admit(message: ClientRequest, read: boolean): { who: AuthPrincipal; rate: SocketRate } | undefined {
        if (this.inFlight >= inFlightLimit || this.queuedChars >= queuedCharsLimit) {
            this.refuse(message.id, "busy", "Too many calls are already open on this connection");
            return undefined;
        }
        const who = this.principal();
        if (who.expiresAt && Date.now() >= who.expiresAt) {
            // The heartbeat closes this socket within thirty seconds; until it does, this is the
            // check the HTTP path makes on every request and this one would otherwise skip.
            this.refuse(message.id, "unauthorized", "This connection's credential has expired");
            return undefined;
        }
        if (!this.withinScope(who, message, read)) {
            this.refuse(message.id, "forbidden", "This session is scoped to a single container");
            return undefined;
        }
        const spent = spendingOf(this.app).spend(who.userId, read, this.budget);
        if (!spent.allowed) {
            this.refuse(message.id, "rate_limited", "Too many requests on this account", spent.rate);
            return undefined;
        }
        return { who, rate: spent.rate };
    }

    /**
     * Whether a scoped session (a render token, ADR 0006) may ask this.
     *
     * The HTTP rule (`auth/plugin.ts`, `enforceScope`) restated for a frame: **reads only**; the
     * operation's **params** — HTTP's path — must name the scoped container and nothing else; and any id
     * in its query must be the scoped one too, but **a query never counts as naming**. An operation
     * whose params name no container answers about something else (the roots, the trash, the shares, a
     * page of the account after a cursor) and is refused unless it is in {@link scopedIdlessOps}.
     *
     * The query half used to count (security review 2026-12-14, M6): `containerFirstCopy` names nothing
     * in its path and takes `after`, a container id, so a render asking `{after: <its own id>}` passed
     * and read a thousand of the account's rows.
     */
    private withinScope(who: AuthPrincipal, message: ClientRequest, read: boolean): boolean {
        const scope = who.scope?.containerId.toLowerCase();
        if (!scope) {
            return true;
        }
        if (!read) {
            return false;
        }
        const idsIn = (values: Record<string, string> | undefined) =>
            Object.values(values ?? {}).flatMap((value) => value.match(uuidPattern) ?? []);
        const named = idsIn(message.params);
        if (named.length === 0 && !scopedIdlessOps.has(message.op)) {
            return false;
        }
        return [...named, ...idsIn(message.query)].every((id) => id.toLowerCase() === scope);
    }

    /**
     * The call's params, query and body through the operation's own schemas, with its idempotency key.
     * Refuses `bad_request` and returns undefined when any of them does not parse.
     */
    private input(message: ClientRequest): OperationInput | undefined {
        const entry = operations[message.op];
        // The route's own schemas, so this is the same refusal the HTTP call gets — and it is an
        // `error` rather than a 400 `response` because nothing ran.
        const params = this.parse(entry.params, message.params ?? {});
        const query = this.parse(entry.query, message.query ?? {});
        const body = this.parse(entry.body, message.body);
        if (!params.ok || !query.ok || !body.ok) {
            this.refuse(message.id, "bad_request", "Request validation failed");
            return undefined;
        }
        return {
            params: params.value,
            query: query.value,
            body: body.value,
            idempotencyKey: message.idempotencyKey
        };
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

    private async answer(message: ClientRequest, answer: Answer, read: boolean, rate: SocketRate): Promise<void> {
        const replyTo = message.id;
        if (answer.body === undefined || answer.body === null) {
            this.sink.send({ channel: "system", type: "response", replyTo, status: answer.status, rate });
            return;
        }
        const text = JSON.stringify(answer.body);
        const etag = read && answer.status === 200 ? etagOf(text) : undefined;
        if (etag && message.ifNoneMatch && matchesEtag(message.ifNoneMatch, etag)) {
            this.sink.send({ channel: "system", type: "response", replyTo, status: 304, etag, rate });
            return;
        }
        this.queuedChars += text.length;
        try {
            await this.send(message, answer, text, rate, etag);
        } finally {
            this.queuedChars -= text.length;
        }
    }

    /** Sends an answer's text: at once when it is small, otherwise in pieces paced by the window. */
    private async send(
        message: ClientRequest,
        answer: Answer,
        text: string,
        rate: SocketRate,
        etag: string | undefined
    ): Promise<void> {
        const replyTo = message.id;
        if (text.length <= immediateChars) {
            this.sink.send({
                channel: "system",
                type: "response",
                replyTo,
                status: answer.status,
                body: answer.body,
                rate,
                ...(etag && { etag })
            });
            return;
        }

        let at = 0;
        while (text.length - at > pieceChars) {
            const piece = text.slice(at, at + pieceChars);
            if (!(await this.room(piece.length))) {
                return;
            }
            this.sink.send({ channel: "system", type: "responsePart", replyTo, text: piece });
            this.sent(piece.length);
            at += pieceChars;
        }
        const last = text.slice(at);
        if (!(await this.room(last.length))) {
            return;
        }
        this.sink.send({
            channel: "system",
            type: "response",
            replyTo,
            status: answer.status,
            // A single frame keeps the body as JSON, as it always has; only an answer that was cut
            // ends with the text of its last piece.
            ...(at === 0 ? { body: answer.body } : { text: last }),
            rate,
            ...(etag && { etag })
        });
        this.sent(last.length);
    }

    /**
     * Waits until `chars` more fits in the socket's window and **reserves it**, answering false (and
     * reserving nothing) if the socket went. The caller sends the frame and then calls {@link sent}.
     *
     * A frame always fits an empty window, so one larger than the window still goes — on its own.
     *
     * Reserved in the same step as the check, not when the frame is sent: an `await` stands between
     * the two, and every answer that finished in the same tick used to pass the check against the
     * same empty window — sixty-four first pieces, four megabytes, past a 256 KiB window.
     */
    private async room(chars: number): Promise<boolean> {
        const socket = this.sink.socket;
        while (
            socket.readyState === socket.OPEN &&
            this.unacknowledged > 0 &&
            this.unacknowledged + chars > windowChars
        ) {
            await new Promise<void>((resolve) => this.waiting.push(resolve));
        }
        if (socket.readyState !== socket.OPEN) {
            return false;
        }
        this.unacknowledged += chars;
        return true;
    }

    /** Asks the peer to say when it has read a frame {@link room} reserved, and frees it then. */
    private sent(chars: number): void {
        let released = false;
        const release = () => {
            if (released) {
                return;
            }
            released = true;
            clearTimeout(timer);
            this.unacknowledged -= chars;
            this.wake();
        };
        // A slow peer still gets its answers, one window per timeout; a closed one wakes everybody.
        const timer = setTimeout(release, ackTimeoutMs);
        pingsOf(this.sink.socket).send(release);
    }

    /** Lets every waiting frame look again, in the order they started waiting. */
    private wake(): void {
        for (const resolve of this.waiting.splice(0)) {
            resolve();
        }
    }

    /** Says that nothing ran. The only frame type allowed to mean that. */
    private refuse(id: string, code: string, message: string, rate?: SocketRate): void {
        this.sink.send({ channel: "system", type: "error", code, message, replyTo: id, ...(rate && { rate }) });
    }
}
