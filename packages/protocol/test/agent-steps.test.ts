import { describe, expect, it } from "vitest";
import { chatNodeSchema } from "../src/agent.js";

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
 * ADR 0091) is the row that made this concrete and is gone from the union as of 2026-09-05; the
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
        // Exactly what a chat written between ADR 0074 and ADR 0091 holds.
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
