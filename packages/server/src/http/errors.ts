import { httpStatusByErrorCode, type ErrorCode } from "@note/protocol";

/**
 * The only error type routes are expected to throw. Anything else that escapes a handler is treated
 * as a bug: it is logged with its stack and reported to the client as an opaque `internal`, because
 * the shape of an unexpected error is not something a client should learn to depend on.
 */
export class AppError extends Error {
    readonly code: ErrorCode;
    readonly statusCode: number;
    readonly details?: Record<string, string>;
    /** Extra context for the log only. Never serialised into a response. */
    readonly context?: Record<string, unknown>;

    constructor(
        code: ErrorCode,
        message: string,
        options: { details?: Record<string, string>; context?: Record<string, unknown>; cause?: unknown } = {}
    ) {
        super(message, { cause: options.cause });
        this.name = "AppError";
        this.code = code;
        this.statusCode = httpStatusByErrorCode[code];
        this.details = options.details;
        this.context = options.context;
    }
}

export const badRequest = (message: string, details?: Record<string, string>): AppError =>
    new AppError("bad_request", message, { details });

export const unauthorized = (message = "Authentication required"): AppError => new AppError("unauthorized", message);

export const forbidden = (message = "Not permitted"): AppError => new AppError("forbidden", message);

export const notFound = (message = "Not found"): AppError => new AppError("not_found", message);

export const conflict = (message: string): AppError => new AppError("conflict", message);

export const internal = (message: string, cause?: unknown): AppError => new AppError("internal", message, { cause });
