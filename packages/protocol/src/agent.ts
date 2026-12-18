import { z } from "zod";
import { idSchema } from "./ids.js";
import { riskSchema } from "./risk.js";

/**
 * The AI agent — a **core platform feature**, not a plugin.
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
 * How much a conversation's turns may do without stopping to ask (ADR 0035).
 *
 * |          | `read` | `write` | `confirm` | `never`     |
 * | -------- | ------ | ------- | --------- | ----------- |
 * | **auto** | runs   | runs    | asks      | not offered |
 * | **ask**  | runs   | asks    | asks      | not offered |
 *
 * `ask` is the default, and the switch says what it means rather than being a checkbox called
 * "auto": auto mode is a real grant — the assistant can rename, move, copy and fill containers
 * without a word — and the two rows above are the whole of the difference.
 */
export const agentModes = ["auto", "ask"] as const;
export type AgentMode = (typeof agentModes)[number];

/**
 * One row of the visible timeline above an answer.
 *
 * Stored with the node rather than derived, because it is a *record of what happened* — which tools
 * ran, with what arguments, how long they took — and re-deriving it would mean re-running them. The
 * model's reasoning is stored the same way and for the same reason; thinking is shown to the user,
 * and thinking nobody can read after the fact is a progress bar.
 */
export const chatStepSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("thinking"),
        text: z.string().max(200_000).default(""),
        /** Wall-clock, for the collapsed summary line. */
        seconds: z.number().nonnegative().optional()
    }),
    /**
     * What the model **said between two calls** — a sentence of narration, not the answer.
     *
     * A turn that takes six rounds usually says something in each of them: "Found the Samples
     * directory. Now let me look up the steps I need." That text arrives on the same stream as the
     * answer and used to be appended to it, so a turn's whole running commentary was collected at
     * the bottom of the transcript and shown *after* the rail it was narrating — six sentences
     * about steps that were already finished, in the place where the reply goes, with the reply.
     *
     * It belongs where it was said. A round whose text is followed by tool calls is a round that had
     * not finished, so its text is a row on the rail; the last round's text is the answer, and that
     * is the only text the message keeps as its content.
     */
    z.object({
        kind: z.literal("said"),
        text: z.string().max(200_000).default("")
    }),
    /**
     * Something the person wrote **while the turn was running** — steering, not a new prompt.
     *
     * A turn that takes a dozen rounds is one somebody watches, and watching it go the wrong way with
     * no way to say so except Stop throws away every round that was right. So the composer stays open
     * while a turn runs, and what is sent is queued on the turn and handed to the model at its next
     * round boundary, as a user message in the place it arrived. It is a row of the rail rather than a
     * node of the tree because that is what it is: part of this turn, said in the middle of it.
     *
     * `id` is the client's, and is also what the prompt's node is called if the turn ends before the
     * message is read — it then becomes the next turn rather than being lost (`turns.ts`).
     */
    z.object({
        kind: z.literal("steer"),
        id: idSchema,
        text: z.string().max(100_000).default("")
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
        /**
         * `awaiting` is a call that has stopped on a person and has not been answered yet. It is a
         * state of the *step* rather than of the turn because that is where it is visible: the
         * timeline shows what is happening, and "waiting for you" is what is happening.
         */
        state: z.enum(["running", "awaiting", "done", "error"]).default("done"),
        /** One line: "4 results", "created “Q3 summary”". What the collapsed row says. */
        summary: z.string().max(2000).default(""),
        /** The tool's own output, verbatim, for the expanded row. */
        detail: z.string().max(100_000).default(""),
        seconds: z.number().nonnegative().optional()
    })
]);

export type ChatStep = z.infer<typeof chatStepSchema>;

/**
 * A node's timeline: the steps this build understands, and no others.
 *
 * **A row is dropped; the message is not.** The obvious spelling — `z.array(chatStepSchema)` — makes
 * one unrecognised row fail the array, which fails the node, and a node that does not validate is a
 * node the reader has nothing to show. So a single step of a kind the reader has never heard of
 * costs **the whole message**: the question, the answer, and the link to the document it was written
 * into, gone with nothing anywhere saying why.
 *
 * The store already knew this. `chat-document.ts`'s `stepsByNode` has always parsed each row on its
 * own and skipped what did not fit, so reading a transcript out of the CRDT was never at risk — and
 * that is why removing the withdrawn `settled` kind (ADR 0074, withdrawn by ADR 0035) needed no
 * migration over stored turns, despite the comment that sat on that union member for a fortnight
 * saying it did.
 *
 * The **wire** did not know it. A node reaches a browser through `chatEventSchema`'s `accepted`,
 * `done`, `parked`, `resumed` and `error` frames and through the transcript response, all of which
 * parse with this schema — and there the strict array was the live risk, in the direction that will
 * matter from here on. A step kind added later is written by a server into frames that older readers
 * parse: a desktop app on a cached shell, a browser that has not reloaded. Under the strict array
 * such a reader loses the conversation. Under this one it loses a row of a rail and is told the rest.
 *
 * **A codec rather than a `.transform()`, because a response schema is read in both directions.**
 * `fastify-type-provider-zod` serialises a reply by *encoding* it through the schema of the route
 * that answers, and a transform is one-way: zod refuses to run it backwards and throws
 * `ZodEncodeError`, which Fastify answers as a 500. So the tolerant spelling silently took
 * `GET /api/chats/:id` out — every transcript whose nodes had a single step, which is every
 * conversation the agent has actually answered. Going the other way there is nothing to do: a step
 * that parsed is already a step, so `encode` is the identity and the tolerance lives, as it should,
 * on the reading side alone.
 */
export const chatStepsSchema = z.codec(z.array(z.unknown()).default([]), z.array(chatStepSchema), {
    decode: (steps) =>
        steps.flatMap((step) => {
            const parsed = chatStepSchema.safeParse(step);
            return parsed.success ? [parsed.data] : [];
        }),
    encode: (steps) => steps
});

/**
 * `running` and `awaiting` are states of a turn that has not settled yet (ADR 0009).
 *
 * They are on the *node* because the node is what a reload reads: an answer being written is in the
 * transcript from its first round, so a browser that arrives in the middle of a turn — or after a
 * restart — shows what there is instead of an empty space under the prompt. `awaiting` says the turn
 * has stopped on a question the person has not answered yet.
 */
export const chatNodeStatuses = ["running", "awaiting", "done", "error", "aborted"] as const;

export type ChatNodeStatus = (typeof chatNodeStatuses)[number];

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
    steps: chatStepsSchema,
    status: z.enum(chatNodeStatuses).default("done"),
    /** Which model answered. Null on user turns and on turns from before a model was recorded. */
    model: z.string().max(200).nullable().default(null),
    error: z.string().max(2000).nullable().default(null),
    /** Containers this turn was given as context (the view group's open tabs). */
    context: z.array(idSchema).default([]),
    /**
     * The **document** this message was written into (ADR 0009), once it has settled.
     *
     * A message is a row here and a page in the tree, and this is the link between them. The client
     * needs it for more than a link: what the transcript renders is the document, so an embed written
     * into it — a table imported out of the model's pipe syntax — shows in the conversation as the
     * container it became rather than as the markdown it arrived as.
     *
     * Null while a turn is still running, and for a message from before this existed.
     */
    containerId: idSchema.nullable().default(null),
    /**
     * Who wrote a `user` node (security review 2026-12-14 M13). A chat can be shared, and a turn runs
     * as the person who prompted it: a message somebody else wrote reaches the model as quoted data,
     * not as that person's own instruction. Null on an answer, and on a message from before it was
     * recorded — which is read as the prompting person's own, as it always was. Optional on the wire
     * so a reader built before it still parses the node.
     */
    authorId: idSchema.nullable().optional(),
    createdAt: z.iso.datetime()
});

export type ChatNode = z.infer<typeof chatNodeSchema>;

/** Where a forked chat came from, so its timeline can say so and link back (volz-tool). */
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
    /** The chat's own mode, or null to follow `UserSettings.defaultAgentMode`. */
    mode: z.enum(agentModes).nullable(),
    /**
     * What that resolves to right now **for the person asking**, so the UI does not have to know the
     * fallback rule. Per person since the security review of 2026-12-14 (M13): a chat's `auto` applies
     * to the turns of whoever chose it, and anybody else's turns in a shared chat run in `ask` until
     * they choose `auto` themselves.
     */
    effectiveMode: z.enum(agentModes),
    /** The root of the active path. Null until the first turn. */
    activeChildId: idSchema.nullable(),
    forkOf: chatForkOriginSchema.nullable(),
    /**
     * What was said before the oldest message still being sent to the model (ADR 0050).
     *
     * A long conversation is compacted rather than truncated: everything up to `summaryThrough` is
     * replaced *in the request* by this paragraph, and the transcript keeps every word. It is on the
     * wire because the reader needs it too — a conversation whose first half was quietly dropped is
     * one whose later answers cannot be understood.
     */
    summary: z.string().nullable().default(null),
    /** The last node the summary covers. Everything after it is still sent verbatim. */
    summaryThrough: idSchema.nullable().default(null),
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
    .object({
        model: z.string().max(200).nullable().optional(),
        /** Null clears it, so the chat follows the user's default again rather than freezing a copy. */
        mode: z.enum(agentModes).nullable().optional()
    })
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
    /** The view group's open containers. Filtered by the ACL guard like any other read. */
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
 * A message written while a turn is running: steering (see the `steer` step).
 *
 * Shaped like {@link clientAgentSendSchema} on purpose. The turn it was meant for can settle between
 * the person pressing Enter and the frame arriving, and then what they wrote is simply the next
 * prompt — so the frame carries what a send needs: the node id it would be stored under and the node
 * it follows. The server picks which of the two it is; the client cannot know.
 */
export const clientAgentSteerSchema = z.object({
    channel: z.literal("agent"),
    type: z.literal("agentSteer"),
    chatId: idSchema,
    /** The steer step's id, and the prompt node's id if it ends up starting a turn of its own. */
    id: idSchema,
    /** The node a new turn would follow: the running answer, which is the last node on screen. */
    parentId: idSchema.nullable(),
    text: z.string().min(1).max(100_000),
    model: z.string().max(200).optional(),
    context: z.array(idSchema).max(50).default([])
});

export type ClientAgentSteer = z.infer<typeof clientAgentSteerSchema>;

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

/**
 * A call that has stopped on a person (ADR 0035).
 *
 * **Addressed to the user, not to the chat**, and that is the one decision here that would have been
 * expensive to undo. ADR 0037's workflows have no composer to ask in — a graph running on a timer at
 * three in the morning still has to be able to stop and wait for somebody — so `chatId` is nullable
 * and everything about answering one is keyed by the request id and the person, never by where it
 * came from. Building it chat-shaped and generalising later would have meant rewriting the client
 * half as well as the server half.
 */
export const approvalRequestSchema = z.object({
    id: idSchema,
    /** The conversation it arose in, or null: a workflow node has no conversation. */
    chatId: idSchema.nullable(),
    /** The operation, as the registry names it. What a sticky grant is keyed by. */
    tool: z.string().min(1).max(120),
    /** Its class for *this* call — `confirm` may be an escalation of a `write`, and it shows as one. */
    risk: riskSchema,
    /**
     * The sentence the person is answering, written by the operation itself.
     *
     * "Move “Q3 notes” into “Archive”" is a question somebody can answer; "run move_container" is
     * not, and neither is a JSON blob. The arguments travel too, for anyone who wants to look.
     */
    question: z.string().max(2000),
    args: z.record(z.string(), z.unknown()).default({}),
    /**
     * Whether "and stop asking about this here" is offered. `write` only — a `confirm` operation has
     * no such button, and that is the entire difference between the two classes.
     */
    stickable: z.boolean(),
    /**
     * Whether saying yes also says yes to what goes **inside** what this call makes (ADR 0035).
     *
     * True for the calls that create a container. The person is approving a folder, and the next
     * three calls put pages in it; asking again for each of those is asking the same question in
     * smaller pieces, and it is what made ask mode unusable for anything with more than one step.
     *
     * It travels so the question can say so. A consent that widens is fine; a consent that widens
     * without saying it does is not, and this is the only place the sentence could be written from.
     */
    grantsContents: z.boolean().default(false),
    /**
     * When it lapses unanswered and is refused, or null when it waits for its answer however long that
     * takes — every question asked in a chat (ADR 0235). A workflow's `ask` still lapses. Nothing in
     * the shell or a plugin reads it, so a window older than the null is not misled by one.
     */
    expiresAt: z.iso.datetime().nullable()
});

export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;

export const approvalAnswers = ["approve", "approveAlways", "reject"] as const;
export type ApprovalAnswer = (typeof approvalAnswers)[number];

/** Answering one. Sent from whichever window the person happens to be in; the first answer wins. */
export const clientAgentApproveSchema = z.object({
    channel: z.literal("agent"),
    type: z.literal("agentApprove"),
    requestId: idSchema,
    answer: z.enum(approvalAnswers)
});

export type ClientAgentApprove = z.infer<typeof clientAgentApproveSchema>;

/**
 * A pending approval, pushed to **every** socket of the user.
 *
 * Every socket, because a person with two windows open must be able to answer in the one they are
 * looking at — and because the turn is blocked, so a request that only reached the window that
 * started it would look like a hang to everybody else.
 */
export const serverApprovalRequestedSchema = z.object({
    channel: z.literal("agent"),
    type: z.literal("approvalRequested"),
    request: approvalRequestSchema
});

/**
 * It has been answered, or it lapsed. Also fanned out, so the other windows take the dialog down
 * rather than showing a question that has already been settled.
 */
export const serverApprovalAnsweredSchema = z.object({
    channel: z.literal("agent"),
    type: z.literal("approvalAnswered"),
    requestId: idSchema,
    /** `expired` is not one of the answers: nobody chose it. */
    outcome: z.enum([...approvalAnswers, "expired"])
});

export const agentEventSchema = z.discriminatedUnion("kind", [
    /** The turn was accepted and the user's node is stored. Carries it so other windows can render it. */
    z.object({ kind: z.literal("accepted"), node: chatNodeSchema }),
    /** Reasoning tokens. Separate from the answer because the chat shows them separately. */
    z.object({ kind: z.literal("thinking"), delta: z.string() }),
    /** Answer tokens. */
    z.object({ kind: z.literal("delta"), text: z.string() }),
    /** A tool call starting, finishing or failing. The same shape the settled node stores. */
    z.object({ kind: z.literal("tool"), step: chatStepSchema }),
    /**
     * The conversation was compacted before this turn ran (ADR 0050).
     *
     * Sent because a window that is open has no other way to find out: the summary lives on the chat
     * rather than on a node, and nothing else about the turn changes when it is written. A reader who
     * is not told sees the transcript carry on as before, which is the one thing compaction must not
     * look like.
     */
    z.object({ kind: z.literal("summarised"), summary: z.string(), through: idSchema }),
    /**
     * The turn stopped on a person and gave its worker back (ADR 0009).
     *
     * The dialog is announced separately, as an approval addressed to the *user* — this says what
     * happened to the *turn*, so a second window can stop showing a spinner for something that is
     * not going to move until somebody answers.
     */
    z.object({ kind: z.literal("parked"), node: chatNodeSchema }),
    /**
     * The question was answered and the turn is moving again.
     *
     * The mirror of `parked`, and it exists because the client cannot infer it. A window that saw a
     * turn park throws its live turn away — nothing is streaming, and the node is authoritative —
     * so every `delta`, `thinking` and `tool` event of the rounds *after* the answer arrived with
     * nothing to apply them to and was dropped. The transcript went on saying "Waiting for you"
     * until the turn settled, minutes of work later, in one jump.
     *
     * The node is carried for the same reason `parked` carries one: a window that never saw the
     * question — one opened since, or one attached to another instance — adopts it wholesale rather
     * than reconstructing what it missed.
     */
    z.object({ kind: z.literal("resumed"), node: chatNodeSchema }),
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
