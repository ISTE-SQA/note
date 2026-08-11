import { z } from "zod";

/**
 * The complete set of error codes the API may return. Clients switch on `code`, never on the message —
 * messages are for humans and may be reworded at any time.
 */
export const errorCodes = [
    "bad_request",
    "unauthorized",
    "forbidden",
    "not_found",
    "conflict",
    "rate_limited",
    "payload_too_large",
    "unsupported_media_type",
    "internal"
] as const;

export type ErrorCode = (typeof errorCodes)[number];

export const apiErrorSchema = z.object({
    error: z.object({
        code: z.enum(errorCodes),
        message: z.string(),
        /** Field-level detail for validation failures, keyed by JSON path. */
        details: z.record(z.string(), z.string()).optional()
    })
});

export type ApiError = z.infer<typeof apiErrorSchema>;

export const httpStatusByErrorCode: Record<ErrorCode, number> = {
    bad_request: 400,
    unauthorized: 401,
    forbidden: 403,
    not_found: 404,
    conflict: 409,
    rate_limited: 429,
    payload_too_large: 413,
    unsupported_media_type: 415,
    internal: 500
};
