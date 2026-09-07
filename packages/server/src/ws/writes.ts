import {
    createContainerRequestSchema,
    moveContainerRequestSchema,
    updateContainerRequestSchema,
    type SocketWriteOp
} from "@note/protocol";
import type { FastifyInstance } from "fastify";
import type { ZodType } from "zod";

/**
 * The writes a socket may ask for, and what each one does (ADR 0138).
 *
 * ### Why this is a registry and not the router
 *
 * The first version dispatched a method and a path through `app.inject`, which ran the real route
 * stack and so could not drift from it. That argument was sound and the design was still wrong: it
 * made **every** write route on the instance reachable over a second transport, and it left the
 * socket carrying HTTP's shape — a synthetic request, a content type, an address that had to be
 * threaded in by hand so one cross-cutting concern would behave. There were more of those waiting.
 *
 * The drift the router protected against turns out to be small here, because the route handlers this
 * stands in for are one line each:
 *
 * - **Validation is shared, not copied.** The schemas below are the same objects the HTTP routes
 *   declare, out of `@note/protocol`.
 * - **The ACL is shared, not copied.** It lives inside `ContainerService`, which takes an actor; the
 *   route does not check anything the service does not.
 * - **The error shape is shared, not copied.** `answerFor` is the error handler's own `AppError`
 *   branch, extracted (`http/error-handler.ts`).
 *
 * What is genuinely this module's own is the rate limit, and it says so where it is applied.
 *
 * ### The rule the caller depends on
 *
 * Everything here either runs or does not. There is no partial dispatch, so the server can promise
 * that an `error` frame means nothing happened — which is what lets a client retry on HTTP without
 * any chance of writing twice. `run` is the only thing that touches state, and it is the last thing
 * called.
 */

export interface SocketWrite {
    /** The route catalogue name this stands for, so the pair can be found from either side. */
    readonly route: string;
    /** The body schema, or `undefined` for an operation that takes none. The route's own object. */
    readonly body: ZodType | undefined;
    /** Whether `containerId` is required. False only for the one that makes a container. */
    readonly needsContainer: boolean;
    run(
        app: FastifyInstance,
        userId: string,
        containerId: string,
        body: unknown
    ): Promise<{ status: number; body?: unknown }>;
}

export const socketWrites: Record<SocketWriteOp, SocketWrite> = {
    containerCreate: {
        route: "containerCreate",
        body: createContainerRequestSchema,
        needsContainer: false,
        run: async (app, userId, _containerId, body) => ({
            status: 201,
            body: await app.containerService.create(userId, body as never)
        })
    },
    containerUpdate: {
        route: "containerUpdate",
        body: updateContainerRequestSchema,
        needsContainer: true,
        run: async (app, userId, containerId, body) => ({
            status: 200,
            body: await app.containerService.update(userId, containerId, body as never)
        })
    },
    containerMove: {
        route: "containerMoveCreate",
        body: moveContainerRequestSchema,
        needsContainer: true,
        run: async (app, userId, containerId, body) => ({
            status: 200,
            body: await app.containerService.move(userId, containerId, body as never)
        })
    },
    containerDelete: {
        route: "containerDelete",
        body: undefined,
        needsContainer: true,
        // 204, as the platform's route answers it.
        run: async (app, userId, containerId) => {
            await app.containerService.remove(userId, containerId);
            return { status: 204 };
        }
    }
};
