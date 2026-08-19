import { z } from "zod";
import { idSchema } from "./ids.js";
import { riskSchema } from "./risk.js";

/**
 * The AI agent (Note.md §8) — a **core platform feature**, not a plugin.
 *
 * Two halves meet here, and they are deliberately different shapes:
 *
 *  - **The transcript is a tree**, fetched and mutated over REST. Every message is a node with a
 *    parent and an `activeChildId`; editing a prompt or retrying an answer hangs a *sibling* under
 *    the same parent, and the `< 1/2 >` switcher walks those siblings. The conversation you see is
 *    the path from the root that follows the active-child pointers, which makes a version switch a
 *    single pointer flip rather than a rewrite of the history (ADR 0009).
 *  - **A turn in flight is a stream**, carried on the `agent` WS channel. Tokens, thinking and
 *    tool-call progress are ephemeral: they are what a running turn looks like, not what it *is*.
 *    The node that lands in the tree when the turn settles is the durable half, and it is pushed to
 *    every window of the same user so a second tab is never left holding half a conversation.
 */

export const chatRoles = ["user", "agent"] as const;
export type ChatRole = (typeof chatRoles)[number];

/**
 * One row of the visible timeline above an answer.
 *
 * Stored with the node rather than derived, because it is a *record of what happened* — which tools
 * ran, with what arguments, how long they took — and re-deriving it would mean re-running them. The
 * model's reasoning is stored the same way and for the same reason; §8.1 asks for visible thinking,
 * and thinking nobody can read after the fact is a progress bar.
 */
export const chatStepSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("thinking"),
        text: z.string().max(200_000).default(""),
        /** Wall-clock, for the collapsed summary line. */
        seconds: z.number().nonnegative().optional()
    }),
    z.object({
        kind: z.literal("tool"),
        /** Correlates the `running` event with the `done` one. */
        callId: z.string().min(1).max(120),
        tool: z.string().min(1).max(120),
        /** The arguments as the model produced them, for the expanded row. */
        args: z.record(z.string(), z.unknown()).default({}),
        /**
         * Which class this call was in (ADR 0035), resolved for *this* call — so an escalation shows
         * as one. Stored with the step because it is as much a record of what happened as the
         * arguments are: "why did it ask about this and not that" should have an answer on screen
         * rather than in a source file. Absent on steps from before classes existed.
         */
        risk: riskSchema.optional(),
        state: z.enum(["running", "done", "error"]).default("done"),
        /** One line: "4 results", "created “Q3 summary”". What the collapsed row says. */
        summary: z.string().max(2000).default(""),
        /** The tool's own output, verbatim, for the expanded row. */
        detail: z.string().max(100_000).default(""),
        seconds: z.number().nonnegative().optional()
    })
]);

export type ChatStep = z.infer<typeof chatStepSchema>;

export const chatNodeStatuses = ["done", "error", "aborted"] as const;

export const chatNodeSchema = z.object({
    id: idSchema,
    /** The chat container this node belongs to. */
    chatId: idSchema,
    /** The message this one follows. Null for a root — the first prompt of the chat, or a version of it. */
    parentId: idSchema.nullable(),
    /** Which child continues the *active* conversation. Null on a leaf. */
    activeChildId: idSchema.nullable(),
    role: z.enum(chatRoles),
    /** Markdown. The prompt as typed, or the answer as the model wrote it. */
    content: z.string().max(1_000_000).default(""),
    steps: z.array(chatStepSchema).default([]),
    status: z.enum(chatNodeStatuses).default("done"),
    /** Which model answered. Null on user turns and on turns from before a model was recorded. */
    model: z.string().max(200).nullable().default(null),
    error: z.string().max(2000).nullable().default(null),
    /** Containers this turn was given as context (the view group's open tabs, §8.1). */
    context: z.array(idSchema).default([]),
    createdAt: z.iso.datetime()
});

export type ChatNode = z.infer<typeof chatNodeSchema>;

/** Where a forked chat came from, so its timeline can say so and link back (§8.1, volz-tool). */
export const chatForkOriginSchema = z.object({
    containerId: idSchema,
    title: z.string(),
    /** The node the fork was taken at — the last message it inherited. */
    at: idSchema
});

export const chatSchema = z.object({
    containerId: idSchema,
    title: z.string(),
    /** The model the next turn will use unless the composer overrides it. */
    model: z.string().max(200).nullable(),
    /** The root of the active path. Null until the first turn. */
    activeChildId: idSchema.nullable(),
    forkOf: chatForkOriginSchema.nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime()
});

export type Chat = z.infer<typeof chatSchema>;

/**
 * A chat with **every** node, not only the active path: the versions are what the switcher walks, and
 * fetching them lazily would mean a round trip behind an arrow key.
 */
export const chatTranscriptSchema = z.object({
    chat: chatSchema,
    nodes: z.array(chatNodeSchema)
});

export type ChatTranscript = z.infer<typeof chatTranscriptSchema>;

/** A row of the "recent chats" menu. Deliberately not the whole {@link chatSchema}: a list is a list. */
export const chatSummarySchema = z.object({
    containerId: idSchema,
    title: z.string(),
    updatedAt: z.iso.datetime()
});

export type ChatSummary = z.infer<typeof chatSummarySchema>;

export const createChatRequestSchema = z.object({
    /** Where it goes in the tree. Defaults to the user's private root. */
    parentId: idSchema.optional(),
    title: z.string().min(1).max(200).optional()
});

export type CreateChatRequest = z.infer<typeof createChatRequestSchema>;

export const setActiveNodeRequestSchema = z.object({
    /** The branch point. Null flips which *root* version the chat opens on. */
    parentId: idSchema.nullable(),
    childId: idSchema
});

export type SetActiveNodeRequest = z.infer<typeof setActiveNodeRequestSchema>;

export const forkChatRequestSchema = z.object({
    /** Everything from the root down to this node, along the active path, is inherited. */
    atNodeId: idSchema
});

export type ForkChatRequest = z.infer<typeof forkChatRequestSchema>;

export const updateChatRequestSchema = z
    .object({ model: z.string().max(200).nullable().optional() })
    .refine((value) => Object.keys(value).length > 0, { message: "Nothing to update" });

export type UpdateChatRequest = z.infer<typeof updateChatRequestSchema>;

/** One entry of the model selector. */
export const agentModelSchema = z.object({
    id: z.string(),
    label: z.string(),
    /** Whether this is what a chat with no model of its own uses. */
    isDefault: z.boolean()
});

export const agentModelsResponseSchema = z.object({
    /** The provider behind them, named so the UI can say "mock" out loud rather than pretend. */
    provider: z.enum(["mock", "litellm"]),
    models: z.array(agentModelSchema)
});

export type AgentModel = z.infer<typeof agentModelSchema>;
export type AgentModelsResponse = z.infer<typeof agentModelsResponseSchema>;

// --- the `agent` WS channel ----------------------------------------------------------------------

/**
 * Start a turn.
 *
 * The two node ids are generated by the client, which is what makes the optimistic render and the
 * persisted tree the same objects rather than two things to reconcile when the answer lands. The
 * server refuses ids it has seen before, so a retried frame cannot fork the tree by accident.
 *
 * `parentId` is the whole of the branching model: send it pointing at the node *before* an existing
 * prompt and the new turn becomes a sibling of that prompt — which is what an edit and a retry are.
 */
export const clientAgentSendSchema = z.object({
    channel: z.literal("agent"),
    type: z.literal("agentSend"),
    chatId: idSchema,
    /** Node id for the user's message. */
    userNodeId: idSchema,
    /** Node id the answer will be stored under; the stream's events carry it from the first token. */
    agentNodeId: idSchema,
    parentId: idSchema.nullable(),
    text: z.string().min(1).max(100_000),
    model: z.string().max(200).optional(),
    /** The view group's open containers (§8.1). Filtered by the ACL guard like any other read. */
    context: z.array(idSchema).max(50).default([])
});

export type ClientAgentSend = z.infer<typeof clientAgentSendSchema>;

/** Stop the running turn. The partial answer is kept — a stopped turn is aborted, not deleted. */
export const clientAgentAbortSchema = z.object({
    channel: z.literal("agent"),
    type: z.literal("agentAbort"),
    chatId: idSchema
});

/**
 * "Answer now" — finish from what has been gathered instead of taking another tool round. The one
 * control volz-tool grew that a long-running agent genuinely needs: a research loop that is *nearly*
 * there is otherwise a choice between waiting and throwing the work away.
 */
export const clientAgentFinalizeSchema = z.object({
    channel: z.literal("agent"),
    type: z.literal("agentFinalize"),
    chatId: idSchema
});

export const agentEventSchema = z.discriminatedUnion("kind", [
    /** The turn was accepted and the user's node is stored. Carries it so other windows can render it. */
    z.object({ kind: z.literal("accepted"), node: chatNodeSchema }),
    /** Reasoning tokens. Separate from the answer because §8.1 shows them separately. */
    z.object({ kind: z.literal("thinking"), delta: z.string() }),
    /** Answer tokens. */
    z.object({ kind: z.literal("delta"), text: z.string() }),
    /** A tool call starting, finishing or failing. The same shape the settled node stores. */
    z.object({ kind: z.literal("tool"), step: chatStepSchema }),
    /** The turn settled. `node` is authoritative — a client that missed deltas can adopt it wholesale. */
    z.object({ kind: z.literal("done"), node: chatNodeSchema }),
    /** The turn failed. The node is stored with `status: "error"` and carries whatever was produced. */
    z.object({ kind: z.literal("error"), node: chatNodeSchema, message: z.string() })
]);

export type AgentEvent = z.infer<typeof agentEventSchema>;

export const serverAgentEventSchema = z.object({
    channel: z.literal("agent"),
    type: z.literal("agentEvent"),
    chatId: idSchema,
    /** The agent node the event belongs to; every event of one turn carries the same id. */
    nodeId: idSchema,
    event: agentEventSchema
});

export type ServerAgentEvent = z.infer<typeof serverAgentEventSchema>;
