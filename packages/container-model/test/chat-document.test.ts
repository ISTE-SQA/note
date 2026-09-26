import { LoroDoc } from "loro-crdt";
import { describe, expect, it } from "vitest";
import type { ChatStep } from "@note/protocol";
import {
    chatIsEmpty,
    linkChatNode,
    readChatActivePath,
    readChatMeta,
    readChatNode,
    readChatTranscript,
    removeChatNode,
    writeChatMeta,
    writeChatNode,
    writeChatSteps,
    type ChatNodeInput
} from "../src/chat-document.js";

/**
 * The `chat@1` layout.
 *
 * Two things are being guarded here and only one of them is behaviour. The first is the transcript
 * itself — the tree, the active path, reading a document written by a build that disagrees with this
 * one. The second is the **write cost**, which is why the layout is shaped the way it is and which
 * nothing else in the suite would notice going wrong: a rail stored as one growing array value still
 * renders correctly, and only the update log knows it has gone quadratic.
 */

const chatId = "01900000-0000-7000-8000-000000000000";
const nodeA = "01900000-0000-7000-8000-00000000000a";
const nodeB = "01900000-0000-7000-8000-00000000000b";
const nodeC = "01900000-0000-7000-8000-00000000000c";

function node(id: string, over: Partial<ChatNodeInput> = {}): ChatNodeInput {
    return {
        id,
        parentId: null,
        role: "user",
        content: "hello",
        status: "done",
        model: null,
        error: null,
        context: [],
        containerId: null,
        createdAt: "2026-09-01T10:00:00.000Z",
        ...over
    };
}

const step = (i: number, size = 2000): ChatStep => ({
    kind: "thinking",
    text: "x".repeat(size),
    seconds: i
});

describe("the chat@1 layout", () => {
    it("is empty until something is said", () => {
        const doc = new LoroDoc();
        expect(chatIsEmpty(doc)).toBe(true);
        expect(readChatTranscript(doc, chatId).nodes).toEqual([]);
        expect(readChatMeta(doc).activeChildId).toBeNull();
    });

    it("reads back a node it was given", () => {
        const doc = new LoroDoc();
        writeChatNode(doc, node(nodeA, { content: "what is a container", context: [nodeB] }));
        const read = readChatNode(doc, chatId, nodeA);
        expect(read?.content).toBe("what is a container");
        expect(read?.context).toEqual([nodeB]);
        expect(read?.chatId).toBe(chatId);
    });

    it("walks the active path and stops at a leaf", () => {
        const doc = new LoroDoc();
        writeChatNode(doc, node(nodeA));
        writeChatNode(doc, node(nodeB, { parentId: nodeA, role: "agent" }));
        writeChatMeta(doc, { activeChildId: nodeA });
        linkChatNode(doc, nodeA, nodeB);

        expect(readChatActivePath(doc, chatId).map((entry) => entry.id)).toEqual([nodeA, nodeB]);
    });

    it("keeps a sibling when the active child is switched", () => {
        const doc = new LoroDoc();
        writeChatNode(doc, node(nodeA));
        writeChatNode(doc, node(nodeB, { parentId: nodeA, content: "first" }));
        writeChatNode(doc, node(nodeC, { parentId: nodeA, content: "retried" }));
        writeChatMeta(doc, { activeChildId: nodeA });
        linkChatNode(doc, nodeA, nodeB);
        expect(readChatActivePath(doc, chatId).at(-1)?.content).toBe("first");

        linkChatNode(doc, nodeA, nodeC);
        expect(readChatActivePath(doc, chatId).at(-1)?.content).toBe("retried");
        // Nothing is ever deleted by editing: the version switched away from is still there.
        expect(readChatTranscript(doc, chatId).nodes).toHaveLength(3);
    });

    it("does not loop on a cycle in the pointers", () => {
        const doc = new LoroDoc();
        writeChatNode(doc, node(nodeA));
        writeChatNode(doc, node(nodeB, { parentId: nodeA }));
        writeChatMeta(doc, { activeChildId: nodeA });
        linkChatNode(doc, nodeA, nodeB);
        linkChatNode(doc, nodeB, nodeA);

        expect(readChatActivePath(doc, chatId).length).toBeLessThanOrEqual(3);
    });

    it("keeps a node's active child when the node itself is rewritten", () => {
        // A running turn upserts its node at every round (ADR 0009). A round that cleared the pointer
        // its predecessor set would detach the rest of the conversation.
        const doc = new LoroDoc();
        writeChatNode(doc, node(nodeA));
        linkChatNode(doc, nodeA, nodeB);
        writeChatNode(doc, node(nodeA, { content: "edited" }));

        expect(readChatNode(doc, chatId, nodeA)?.activeChildId).toBe(nodeB);
    });

    it("drops what it cannot read rather than refusing the conversation", () => {
        const doc = new LoroDoc();
        writeChatNode(doc, node(nodeA));
        // A node from a build that disagrees with this one: no role, no status.
        doc.getMap("nodes").set(nodeB, { parentId: nodeA, whatIsThis: true });
        // ...and a step shape this build has never heard of.
        doc.getMap("steps").set(`${nodeA}.0`, { kind: "interpretive-dance" });

        const { nodes } = readChatTranscript(doc, chatId);
        expect(nodes.map((entry) => entry.id)).toEqual([nodeA]);
        expect(nodes[0]!.steps).toEqual([]);
    });

    it("orders a rail numerically, not lexically", () => {
        const doc = new LoroDoc();
        writeChatNode(doc, node(nodeA));
        writeChatSteps(
            doc,
            nodeA,
            Array.from({ length: 12 }, (_, i) => step(i, 8))
        );
        // `10` sorts before `2` as a string; a rail in that order reads as a different conversation.
        expect(readChatNode(doc, chatId, nodeA)?.steps.map((s) => (s.kind === "thinking" ? s.seconds : -1))).toEqual([
            0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11
        ]);
    });

    it("shortens a rail that shrank", () => {
        // `runtime.ts` splices a parked call out before re-appending it, so a rail can get shorter.
        const doc = new LoroDoc();
        writeChatNode(doc, node(nodeA));
        writeChatSteps(doc, nodeA, [step(0, 8), step(1, 8), step(2, 8)]);
        writeChatSteps(doc, nodeA, [step(0, 8)]);

        expect(readChatNode(doc, chatId, nodeA)?.steps).toHaveLength(1);
    });

    it("takes a node's steps with it", () => {
        const doc = new LoroDoc();
        writeChatNode(doc, node(nodeA));
        writeChatSteps(doc, nodeA, [step(0, 8), step(1, 8)]);
        removeChatNode(doc, nodeA);

        expect(readChatTranscript(doc, chatId).nodes).toEqual([]);
        expect(doc.getMap("steps").size).toBe(0);
    });

    /**
     * The reason `steps` is a map of its own.
     *
     * A `LoroMap` key is a last-write-wins register whose op carries the whole value, and the log is
     * append-only — so a rail rewritten once per round as one array costs `Σ k·stepSize`. This asserts
     * the shape of the curve rather than a byte count: doubling the rounds must not much more than
     * double the log, which is exactly what the array layout fails.
     *
     * Put the bug back to see it fail: replace the `writeChatSteps` call with
     * `nodes.set(id, { ...node, steps })` and the ratio goes from ~2 to ~4.
     */
    it("writes a rail in bytes linear in its length", () => {
        function cost(rounds: number): number {
            const doc = new LoroDoc();
            writeChatNode(doc, node(nodeA, { role: "agent" }));
            doc.commit();
            const steps: ChatStep[] = [];
            let bytes = 0;
            for (let round = 0; round < rounds; round += 1) {
                const before = doc.oplogVersion();
                steps.push(step(round));
                writeChatSteps(doc, nodeA, steps);
                doc.commit();
                bytes += doc.export({ mode: "update", from: before }).length;
            }
            return bytes;
        }

        const short = cost(12);
        const long = cost(24);
        // Linear would be 2.0; the array-value layout measures ~4 at this size and worse as it grows.
        expect(long / short).toBeLessThan(2.6);
    });
});
