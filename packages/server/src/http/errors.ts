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

/** 400: the request is malformed; `details` names the offending fields. */
export const badRequest = (message: string, details?: Record<string, string>): AppError =>
    new AppError("bad_request", message, { details });

/** 401: no credential, or one that is no longer good. */
export const unauthorized = (message = "Authentication required"): AppError => new AppError("unauthorized", message);

/** 403: the caller is known and may not do this. */
export const forbidden = (message = "Not permitted"): AppError => new AppError("forbidden", message);

/** 404: no such thing — also what a caller is told about something it may not learn exists. */
export const notFound = (message = "Not found"): AppError => new AppError("not_found", message);

/** 409: the request contradicts the current state. */
export const conflict = (message: string): AppError => new AppError("conflict", message);

/** 500: our fault. The message is sent; `cause` rides on the error into the log. */
export const internal = (message: string, cause?: unknown): AppError => new AppError("internal", message, { cause });
