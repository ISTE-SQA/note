import { describe, expect, it } from "vitest";
import { z } from "zod";
import { chatNodeSchema, chatTranscriptSchema } from "../src/agent.js";

/**
 * What a node does with a step row it does not recognise.
 *
 * The one property here is that **an unreadable row costs a row**. A node reaches a browser through
 * the chat event frames and the transcript response, all of which parse with `chatNodeSchema`, and a
 * node that fails to parse is a message the reader cannot show at all — the question, the answer and
 * the link to the document it was written into, gone with nothing on screen saying why. Under
 * `z.array(chatStepSchema)` one unknown `kind` in a rail did exactly that.
 *
 * It is a forward-compatibility test rather than a historical one. `settled` (ADR 0074, withdrawn by
 * ADR 0035) is the row that made this concrete and is gone from the union as of 2026-09-05; the
 * kinds that will exercise it are the ones added after this file was written, arriving at a desktop
 * app on a cached shell or a browser that has not reloaded.
 */

const nodeId = "01900000-0000-7000-8000-00000000000a";
const chatId = "01900000-0000-7000-8000-000000000000";

function node(steps: unknown[]): unknown {
    return {
        id: nodeId,
        chatId,
        parentId: null,
        activeChildId: null,
        role: "agent",
        content: "made it",
        steps,
        status: "done",
        model: "test",
        error: null,
        context: [],
        containerId: null,
        createdAt: "2026-09-05T10:00:00.000Z"
    };
}

describe("a node's steps", () => {
    it("keeps the message when a row is of a kind it has never heard of", () => {
        const parsed = chatNodeSchema.safeParse(
            node([
                { kind: "thinking", text: "first" },
                { kind: "interpretive-dance", text: "?" },
                { kind: "said", text: "second" }
            ])
        );

        expect(parsed.success).toBe(true);
        expect(parsed.data?.content).toBe("made it");
        expect(parsed.data?.steps.map((step) => step.kind)).toEqual(["thinking", "said"]);
    });

    it("drops a withdrawn settled row rather than the turn that carries it", () => {
        // Exactly what a chat written between ADR 0074 and ADR 0035 holds.
        const parsed = chatNodeSchema.safeParse(
            node([
                { kind: "tool", callId: "c1", tool: "create_container", summary: "created “Q3”" },
                { kind: "settled", summary: "Filed the three invoices", left: "", touched: [] }
            ])
        );

        expect(parsed.success).toBe(true);
        expect(parsed.data?.steps.map((step) => step.kind)).toEqual(["tool"]);
    });

    it("still applies a step's own defaults to the rows it keeps", () => {
        // The tolerant array must not become a cast: a row that parses is a row that was filled in.
        const parsed = chatNodeSchema.safeParse(node([{ kind: "tool", callId: "c1", tool: "read_container" }]));

        const step = parsed.data?.steps[0];
        expect(step).toMatchObject({ kind: "tool", state: "done", args: {}, summary: "", detail: "" });
    });

    it("reads a node with no steps at all", () => {
        expect(chatNodeSchema.safeParse(node([])).data?.steps).toEqual([]);
    });
});

/**
 * The direction the tolerant array forgot about, and the one a person notices first.
 *
 * `fastify-type-provider-zod` serialises a reply by **encoding** it through the route's response
 * schema, so `chatTranscriptSchema` is read backwards on every `GET /api/chats/:id`. A
 * `.transform()` cannot be read backwards — zod throws `ZodEncodeError` and Fastify answers 500 —
 * which took the whole transcript route out for any conversation whose nodes had a single step,
 * meaning every conversation the agent had actually answered. The reader kept working, so the
 * failure looked like a chat that would not open rather than like a schema.
 */
describe("a transcript on its way out", () => {
    const transcript = {
        chat: {
            containerId: chatId,
            title: "Offline chat",
            model: "test",
            mode: null,
            effectiveMode: "ask",
            activeChildId: nodeId,
            forkOf: null,
            summary: null,
            summaryThrough: null,
            createdAt: "2026-09-05T10:00:00.000Z",
            updatedAt: "2026-09-05T10:00:00.000Z"
        },
        nodes: [
            chatNodeSchema.parse(
                node([
                    { kind: "thinking", text: "first" },
                    { kind: "tool", callId: "c1", tool: "read_container", summary: "read “Q3”" }
                ])
            )
        ]
    };

    it("serialises a node that has steps", () => {
        const encoded = z.safeEncode(chatTranscriptSchema, transcript);

        expect(encoded.success).toBe(true);
        expect(encoded.data?.nodes[0]?.steps).toHaveLength(2);
    });

    it("serialises a node that has none", () => {
        const empty = { ...transcript, nodes: [chatNodeSchema.parse(node([]))] };

        expect(z.safeEncode(chatTranscriptSchema, empty).success).toBe(true);
    });
});
