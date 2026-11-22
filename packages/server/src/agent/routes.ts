import {
    agentModelsResponseSchema,
    apiErrorSchema,
    approvalRequestSchema,
    chatSchema,
    chatSummarySchema,
    chatTranscriptSchema,
    createChatRequestSchema,
    forkChatRequestSchema,
    idSchema,
    setActiveNodeRequestSchema,
    updateChatRequestSchema
} from "@note/protocol";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";

const idParam = z.object({ id: idSchema });

/**
 * The agent's REST surface: the durable half of a chat (Note.md §8.1, ADR 0009).
 *
 * Everything here is about the transcript *tree* — reading it, switching which version is live,
 * forking it. Running a turn is not here: that is a stream, and it lives on the `agent` WS channel.
 * The split is the same one the rest of the platform makes between a document (REST + CRDT) and the
 * keystrokes that build it.
 *
 * A chat is a container, so most of what a chat app needs is already there: chats appear in the
 * sidebar, in search and in the trash like everything else, and the ACL guard behind `ChatService`
 * is the same guard that decides those. The one thing the tree cannot answer is "which conversations
 * have I been having lately", which is what `GET /api/chats` is for and all it is for.
 */
export async function registerAgentRoutes(app: FastifyInstance): Promise<void> {
    registerAgentStateRoutes(app);
    registerChatListRoutes(app);
    registerChatRoutes(app);
    registerChatTreeRoutes(app);
}

/** What the assistant is right now, for this person: the models on offer and the approvals it is waiting on. */
function registerAgentStateRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.get(
        "/api/agent/models",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["agent"],
                response: { 200: agentModelsResponseSchema, 401: apiErrorSchema }
            }
        },
        async () => ({ provider: app.llmProvider.name, models: await app.llmProvider.models() })
    );

    /**
     * What the assistant is waiting to be told, for this person, right now.
     *
     * A reconnecting client needs it: an approval is pushed over the socket, and a window that was
     * opened — or reloaded, or unsuspended — after the push has no way to learn about a turn that is
     * blocked on it. Without this the symptom is a conversation that appears to have stopped, with
     * the answer sitting in another tab.
     *
     * By **user**, not by chat, for the same reason the service is (ADR 0037 item 6): a workflow's
     * approval has no chat to be listed under and still has to be findable.
     */
    routes.get(
        "/api/agent/approvals",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["agent"],
                response: { 200: z.array(approvalRequestSchema), 401: apiErrorSchema }
            }
        },
        async (request) => app.approvals.outstanding(request.principal!.userId)
    );
}

/** `/api/chats`: the conversations someone has been having lately, and starting a new one. */
function registerChatListRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.get(
        "/api/chats",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["agent"],
                response: { 200: z.array(chatSummarySchema), 401: apiErrorSchema }
            }
        },
        async (request) => app.chats.list(request.principal!.userId)
    );

    routes.post(
        "/api/chats",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["agent"],
                body: createChatRequestSchema,
                response: { 201: chatSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request, reply) => {
            const chat = await app.chats.create(request.principal!.userId, request.body);
            return reply.status(201).send(chat);
        }
    );
}

/** `/api/chats/:id`: one conversation's transcript, and changing its model or mode. */
function registerChatRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.get(
        "/api/chats/:id",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["agent"],
                params: idParam,
                response: { 200: chatTranscriptSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => app.chats.transcript(request.principal!.userId, request.params.id)
    );

    routes.patch(
        "/api/chats/:id",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["agent"],
                params: idParam,
                body: updateChatRequestSchema,
                response: { 200: chatSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => app.chats.update(request.principal!.userId, request.params.id, request.body)
    );
}

/** The transcript tree: switching which version of a turn is live, and forking at a node. */
function registerChatTreeRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.post(
        "/api/chats/:id/active",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["agent"],
                params: idParam,
                body: setActiveNodeRequestSchema,
                response: {
                    204: z.null(),
                    400: apiErrorSchema,
                    403: apiErrorSchema,
                    404: apiErrorSchema,
                    409: apiErrorSchema
                }
            }
        },
        async (request, reply) => {
            await app.chats.setActive(
                request.principal!.userId,
                request.params.id,
                request.body.parentId,
                request.body.childId
            );
            return reply.status(204).send(null);
        }
    );

    routes.post(
        "/api/chats/:id/fork",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["agent"],
                params: idParam,
                body: forkChatRequestSchema,
                response: { 201: chatSchema, 400: apiErrorSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request, reply) => {
            const chat = await app.chats.fork(request.principal!.userId, request.params.id, request.body.atNodeId);
            return reply.status(201).send(chat);
        }
    );
}
