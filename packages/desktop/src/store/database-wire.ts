import type { Level } from "../logger.js";

/** What crosses between `database.ts` and `database-worker.ts`. */

export type Call = {
    id: number;
    /**
     * Asked for while a request to the local origin waits on it: run before anything not asked for
     * that way (`database-worker.ts`). Absent is the walk, the push and the projection's timer.
     */
    urgent?: boolean;
    /**
     * When the main thread sent it, on the clock both threads share (`performance.timeOrigin` plus
     * `performance.now()`), so the thread can say how long the message took to be read. See `deliverMs`.
     */
    sentAt?: number;
} & (
    | { method: "open" | "clear" | "forgetSetAside" | "close" | "checkpoint" }
    | { method: "query" | "write"; text: string; params: unknown[] }
    | { method: "exec"; text: string }
);

export type Reply =
    | {
          id: number;
          ok: true;
          value: unknown;
          /** How long the engine took with it, from its turn coming to its answer — not the wait. */
          ranMs?: number;
          /**
           * What the engine ran while this call waited for its turn (2026-11-21): calls some request
           * was waiting on, and calls none was (the walk, the push, the projection), in milliseconds,
           * and the longest single one of the second kind. See `RequestCost.dbAhead`.
           */
          ahead?: { urgent: number; rest: number; restMax: number };
          /**
           * From being sent to the thread reading it (2026-11-24). Only a thread busy outside its queue
           * — one statement nobody asked for holding it, or a frozen process thawing — makes this more
           * than a millisecond, and nothing in `ahead` can see that wait. See `RequestCost.dbDeliver`.
           */
          deliverMs?: number;
      }
    | { id: number; ok: false; error: unknown }
    | { log: Level; fields: unknown; message?: string };

/** What the thread is started with, beside the key. */
export interface ThreadData {
    directory: string;
    options: { checkpointAfterMs?: number };
    /** One `Int32Array` slot, set to 1 once the engine has closed. See `LocalDatabase.waitClosed`. */
    closed: SharedArrayBuffer;
}

interface WireError {
    __error: { name: string; message: string; stack?: string; cause?: unknown; [key: string]: unknown };
}

/**
 * Errors, made into something a message can carry **with everything the log wants from them**.
 *
 * Structured clone keeps an error's message and loses the rest: a Postgres error's `code`, `detail`
 * and `position`, and the `cause` a `fetch` failure keeps its whole answer in. Only errors are
 * touched, at the top and one level into a log line's fields, which is everywhere they occur.
 */
export function toWire(value: unknown): unknown {
    if (value instanceof Error) {
        return errorToWire(value);
    }
    if (
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.getPrototypeOf(value) === Object.prototype
    ) {
        const out: Record<string, unknown> = {};
        for (const [key, field] of Object.entries(value)) {
            out[key] = field instanceof Error ? errorToWire(field) : field;
        }
        return out;
    }
    return value;
}

function errorToWire(error: Error, depth = 0): WireError {
    const extra: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(error)) {
        if (typeof field !== "function" && typeof field !== "object") {
            extra[key] = field;
        }
    }
    return {
        __error: {
            ...extra,
            name: error.name,
            message: error.message,
            stack: error.stack,
            ...(error.cause instanceof Error && depth < 4 && { cause: errorToWire(error.cause, depth + 1) })
        }
    };
}

/** Undoes {@link toWire}: an error comes back as an `Error`, with its fields and its cause. */
export function fromWire(value: unknown): unknown {
    if (isWireError(value)) {
        return errorFromWire(value);
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
        const out: Record<string, unknown> = {};
        for (const [key, field] of Object.entries(value)) {
            out[key] = isWireError(field) ? errorFromWire(field) : field;
        }
        return out;
    }
    return value;
}

function isWireError(value: unknown): value is WireError {
    return Boolean(value && typeof value === "object" && "__error" in value);
}

function errorFromWire(wire: WireError): Error {
    const { name, message, stack, cause, ...extra } = wire.__error;
    const error = new Error(message, isWireError(cause) ? { cause: errorFromWire(cause) } : undefined);
    error.name = name;
    if (stack) {
        error.stack = stack;
    }
    return Object.assign(error, extra);
}
