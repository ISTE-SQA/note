import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import type { SocketOp, SocketRate } from "@note/protocol";

/**
 * The container operations this process sends the server on its own socket, answered by id (ADR 0138).
 *
 * A module of its own because it is a small protocol inside the socket — a table of calls in flight,
 * the pieces of a long answer, and the three ways a call ends — that needs nothing of the gateway but
 * whether there is a socket to send on. See `SyncGateway.request` for where it sits.
 */

/** A container operation this process sends the server on its own socket (ADR 0138). */
export interface UpstreamCall {
    op: SocketOp;
    params?: Record<string, string> | undefined;
    query?: Record<string, string> | undefined;
    body?: unknown;
    ifNoneMatch?: string | undefined;
    idempotencyKey?: string | undefined;
}

/** What the server answered: its status, its JSON as text, and a read's entity tag. */
export interface UpstreamAnswer {
    status: number;
    text?: string | undefined;
    etag?: string | undefined;
    /** What is left of the account's budget, as HTTP's `x-ratelimit-*` headers say it. */
    rate?: SocketRate | undefined;
}

/**
 * No answer was to be had — no server, no connection, or a connection that went away with the call on
 * it. The origin treats it exactly as it treats a `fetch` that could not reach anything.
 */
class UpstreamUnavailable extends Error {
    constructor(reason: string) {
        super(reason);
        this.name = "UpstreamUnavailable";
    }
}

/** The server ran nothing: an `error` frame answering the call (ADR 0138). */
export class UpstreamRefusal extends Error {
    constructor(
        readonly code: string,
        message: string,
        /** On a `rate_limited` refusal: the budget that refused it, and so when to ask again. */
        readonly rate?: SocketRate
    ) {
        super(message);
        this.name = "UpstreamRefusal";
    }
}

interface UpstreamPending {
    readonly frame: Record<string, unknown> & { id: string };
    sent: boolean;
    /** Told each time a piece of the answer arrives, so a caller's deadline can be on silence. */
    progress?: (() => void) | undefined;
    resolve(answer: UpstreamAnswer): void;
    reject(error: Error): void;
}

/** The fields of a server frame that answer a call: `response`, `responsePart` or `error`. */
export interface CallAnswerFrame {
    type?: string;
    replyTo?: string;
    status?: number;
    body?: unknown;
    text?: string;
    etag?: string;
    code?: string;
    message?: string;
    rate?: SocketRate;
}

/** What the calls ask of the gateway about its socket to the server. */
export interface CallLink {
    /** Whether there is a server to ask at all: one is configured and the socket is not held down. */
    reachable(): boolean;
    /** The socket to the server, connecting or welcomed; undefined when there is none. */
    socket(): WebSocket | undefined;
    /** Whether that socket has been welcomed. */
    ready(): boolean;
}

/** The calls in flight on the gateway's socket, sent once it is welcomed and settled by their answers. */
export class UpstreamCalls {
    /**
     * Container operations on their way to the server, by id (ADR 0138). See `SyncGateway.request`.
     *
     * Held until the socket is welcomed, and broken — not kept — when it goes: the caller is the
     * origin, which already knows what to do with a server that could not be reached, and a write
     * whose socket died under it is the same unknown it was over HTTP.
     */
    private readonly calls = new Map<string, UpstreamPending>();
    private readonly callPieces = new Map<string, string[]>();

    constructor(private readonly link: CallLink) {}

    /** Sends `call` as soon as the socket is welcomed and settles with its answer. See `SyncGateway.request`. */
    request(call: UpstreamCall, signal?: AbortSignal, progress?: () => void): Promise<UpstreamAnswer> {
        if (signal?.aborted) {
            return Promise.reject(new DOMException("Aborted", "AbortError"));
        }
        if (!this.link.reachable()) {
            return Promise.reject(new UpstreamUnavailable("there is no server to ask"));
        }
        const id = randomUUID();
        const frame = {
            channel: "system",
            type: "request",
            id,
            op: call.op,
            ...(call.params && { params: call.params }),
            ...(call.query && { query: call.query }),
            ...(call.body !== undefined && { body: call.body }),
            ...(call.ifNoneMatch && { ifNoneMatch: call.ifNoneMatch }),
            ...(call.idempotencyKey && { idempotencyKey: call.idempotencyKey })
        };
        return new Promise<UpstreamAnswer>((resolve, reject) => {
            const settle = (finish: () => void) => {
                this.calls.delete(id);
                this.callPieces.delete(id);
                signal?.removeEventListener("abort", onAbort);
                finish();
            };
            const onAbort = () => {
                if (this.calls.get(id)?.sent) {
                    this.link.socket()?.send(JSON.stringify({ channel: "system", type: "cancel", id }));
                }
                settle(() => reject(new DOMException("Aborted", "AbortError")));
            };
            this.calls.set(id, {
                frame,
                sent: false,
                progress,
                resolve: (answer) => settle(() => resolve(answer)),
                reject: (error) => settle(() => reject(error))
            });
            signal?.addEventListener("abort", onAbort, { once: true });
            if (this.link.ready()) {
                this.send();
            } else if (!this.link.socket()) {
                /*
                 * **No connection and none being made: unreachable, now** — as a `fetch` with no
                 * network fails at once. The origin answers from the copy and the outbox keeps a
                 * write, and the socket comes back on its own schedule, or sooner when the window's
                 * probe reaches the server (`serverAnswered`).
                 *
                 * This first nudged a connection instead, which reset the backoff on every call a
                 * window made while offline and kept the app forever "connecting" rather than
                 * offline: the window took 34 s to say so where it had taken under 20.
                 */
                this.calls.get(id)?.reject(new UpstreamUnavailable("there is no connection to the server"));
            }
        });
    }

    /** Sends every call not yet sent, when the socket is welcomed and open; otherwise nothing. */
    send(): void {
        const socket = this.link.socket();
        if (!socket || !this.link.ready() || socket.readyState !== WebSocket.OPEN) {
            return;
        }
        for (const pending of this.calls.values()) {
            if (!pending.sent) {
                pending.sent = true;
                socket.send(JSON.stringify(pending.frame));
            }
        }
    }

    /** Every call on a socket that has gone, or waiting on an attempt that failed, is told so. */
    breakAll(reason: string): void {
        this.callPieces.clear();
        for (const pending of [...this.calls.values()]) {
            pending.reject(new UpstreamUnavailable(reason));
        }
    }

    /** An answer addressed to one of {@link calls}, or `false` when it is somebody else's frame. */
    answered(parsed: CallAnswerFrame): boolean {
        const pending = parsed.replyTo ? this.calls.get(parsed.replyTo) : undefined;
        if (!pending || !parsed.replyTo) {
            return false;
        }
        if (parsed.type === "responsePart") {
            const held = this.callPieces.get(parsed.replyTo) ?? [];
            held.push(parsed.text ?? "");
            this.callPieces.set(parsed.replyTo, held);
            pending.progress?.();
            return true;
        }
        if (parsed.type === "error") {
            pending.reject(new UpstreamRefusal(parsed.code ?? "internal", parsed.message ?? "Refused", parsed.rate));
            return true;
        }
        const text =
            parsed.text !== undefined
                ? (this.callPieces.get(parsed.replyTo) ?? []).join("") + parsed.text
                : parsed.body === undefined
                  ? undefined
                  : JSON.stringify(parsed.body);
        pending.resolve({ status: parsed.status ?? 500, text, etag: parsed.etag, rate: parsed.rate });
        return true;
    }
}
