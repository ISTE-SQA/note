import type { ApiError } from "@note/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { hasZodFastifySchemaValidationErrors, isResponseSerializationError } from "fastify-type-provider-zod";
import { ZodError } from "zod";
import { AppError } from "./errors.js";

/**
 * One error handler for the whole API. Every failure leaves through here, which is what makes the
 * error shape in `@note/protocol` a real contract rather than an aspiration.
 */
export function registerErrorHandler(app: FastifyInstance): void {
    app.setNotFoundHandler((request, reply) => {
        const body: ApiError = {
            error: { code: "not_found", message: `No route for ${request.method} ${request.url}` }
        };
        void reply.status(404).send(body);
    });

    app.setErrorHandler((error, request, reply) => {
        if (hasZodFastifySchemaValidationErrors(error)) {
            const details: Record<string, string> = {};
            for (const issue of error.validation) {
                details[issue.instancePath || "(body)"] = issue.message ?? "invalid";
            }
            request.log.debug({ err: error }, "request validation failed");
            return reply.status(400).send({
                error: { code: "bad_request", message: "Request validation failed", details }
            } satisfies ApiError);
        }

        if (isResponseSerializationError(error)) {
            // The handler produced something the response schema rejects. That is our bug, not the
            // caller's, so it is logged loudly and reported as an internal error.
            request.log.error({ err: error, cause: error.cause }, "response serialization failed");
            return reply.status(500).send({
                error: { code: "internal", message: "Internal server error" }
            } satisfies ApiError);
        }

        if (error instanceof AppError) {
            const level = error.statusCode >= 500 ? "error" : "info";
            request.log[level]({ err: error, ...error.context }, error.message);
            return reply.status(error.statusCode).send({
                error: { code: error.code, message: error.message, ...(error.details && { details: error.details }) }
            } satisfies ApiError);
        }

        if (error instanceof ZodError) {
            request.log.debug({ err: error }, "zod validation failed outside the schema layer");
            return reply.status(400).send({
                error: { code: "bad_request", message: "Invalid input" }
            } satisfies ApiError);
        }

        return answerUnclassified(error, request, reply);
    });
}

/**
 * The errors no branch of the handler recognises: Fastify's own keep the status they carry (a 429
 * with a capped `Retry-After`), and anything at 500 or above is logged as unhandled.
 */
function answerUnclassified(error: unknown, request: FastifyRequest, reply: FastifyReply): FastifyReply {
    // Fastify's own errors (rate limit, payload size, malformed JSON) carry a usable status.
    // The narrowing above leaves `error` as `unknown` here, so it is read back defensively.
    const fastifyError = error as { statusCode?: number; message?: string };
    const statusCode = fastifyError.statusCode ?? 500;
    if (statusCode < 500) {
        request.log.info({ err: error }, "request failed");
        if (statusCode === 429) {
            reply.header("retry-after", String(retryAfterSeconds(reply.getHeader("retry-after"))));
        }
        return reply.status(statusCode).send({
            error: {
                code: statusCode === 429 ? "rate_limited" : "bad_request",
                message: fastifyError.message ?? "Request failed"
            }
        } satisfies ApiError);
    }

    request.log.error({ err: error }, "unhandled error");
    return reply.status(500).send({
        error: { code: "internal", message: "Internal server error" }
    } satisfies ApiError);
}

/**
 * What an error becomes, for a transport that is not HTTP (ADR 0138).
 *
 * **The same mapping the handler above uses**, for the branch a socket write can actually reach: the
 * services throw `AppError` and nothing else, so a container write refused over the socket answers
 * with the status, code and message the identical HTTP call would produce. Extracted rather than
 * reimplemented — an error shape that agreed with the contract on one transport and not the other
 * would be worse than either transport not existing.
 *
 * Anything that is not an `AppError` is somebody's bug, not the caller's, and is a 500 here as it is
 * there. The caller logs it; this only says what to send.
 */
export function answerFor(error: unknown): { status: number; body: ApiError } {
    if (error instanceof AppError) {
        return {
            status: error.statusCode,
            body: {
                error: { code: error.code, message: error.message, ...(error.details && { details: error.details }) }
            }
        };
    }
    return { status: 500, body: { error: { code: "internal", message: "Internal server error" } } };
}

/**
 * `Retry-After` for a rate-limited response, in seconds. Automated callers — plugin services above
 * all — honour it exactly, so it is capped below a minute: a client that parks for longer than that
 * is indistinguishable from one that has hung, and the rate limiter's window is a minute anyway.
 */
export function retryAfterSeconds(existing: number | string | string[] | undefined): number {
    const parsed = Number.parseInt(String(Array.isArray(existing) ? existing[0] : (existing ?? "")), 10);
    return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 59) : 30;
}
