import type { Chat, ChatNode, ChatStep } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { chatSession } from "../src/lib/state.js";

/**
 * What a window draws while a turn is parked on a question, and after it is answered (ADR 0094).
 *
 * The reported failure: "when I answer any of these permission things in the chat, afterwards it
 * still shows the waiting for permission in chat and does not show further steps until that step is
 * completed, even though it clearly is still doing it as the agent eventually finishes."
 *
 * It was all one cause. Parking throws the live turn away — correctly, because nothing is streaming
 * and the stored node is the whole truth — and every handler for a *fragment* begins "if there is a
 * live turn". So the tool calls, the thinking and the answer of every round after the answer had
 * nothing to be applied to and were dropped on the floor, and the transcript sat on the question
 * until the settled node arrived minutes later, in one jump.
 *
 * These drive the session the way the socket does, because that is the only seam: `handle` is what
 * the shell hands each frame to, and everything else about a live turn is derived from it.
 */
const chatId = "01a00000-0000-7000-8000-000000000001";
const userNodeId = "01a00000-0000-7000-8000-000000000002";
const agentNodeId = "01a00000-0000-7000-8000-000000000003";

function chat(): Chat {
    return {
        containerId: chatId,
        title: "A conversation",
        model: null,
        mode: "ask",
        effectiveMode: "ask",
        activeChildId: null,
        forkOf: null,
        summary: null,
        summaryThrough: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };
}

function node(over: Partial<ChatNode> & Pick<ChatNode, "id" | "role">): ChatNode {
    return {
        chatId,
        parentId: null,
        activeChildId: null,
        content: "",
        steps: [],
        status: "done",
        model: null,
        containerId: null,
        error: null,
        context: [],
        createdAt: new Date().toISOString(),
        ...over
    };
}

/** The call the turn stopped on, as the server stores it: one row, waiting. */
const waiting: ChatStep = {
    kind: "tool",
    callId: "call_1",
    tool: "create_container",
    args: { parentId: "01a00000-0000-7000-8000-00000000000a", title: "Trip" },
    state: "awaiting",
    risk: "write",
    summary: "Create a directory called “Trip”",
    detail: ""
};

/** A conversation that has just parked on that question, with a live turn thrown away. */
function parked() {
    const session = chatSession(`${chatId}-${Math.random()}`);
    session.adopt(chat());
    session.handle(agentNodeId, { kind: "accepted", node: node({ id: userNodeId, role: "user", content: "make it" }) });
    session.handle(agentNodeId, {
        kind: "parked",
        node: node({ id: agentNodeId, role: "agent", parentId: userNodeId, status: "awaiting", steps: [waiting] })
    });
    return session;
}

describe("a turn that stopped on a question", () => {
    it("is drawn as waiting until somebody answers", () => {
        const session = parked();
        const last = session.turns.value.at(-1)!;
        expect(last.node.status).toBe("awaiting");
        expect(last.node.steps).toEqual([waiting]);
        expect(session.streaming.value, "the composer stays shut while it waits").toBe(true);
    });

    it("stops saying it is waiting the moment the answer is in", () => {
        const session = parked();
        session.resuming();
        expect(session.turns.value.at(-1)!.node.status, "optimism, before the frame arrives").toBe("running");
    });

    it("draws the steps that follow the answer, rather than nothing until the turn ends", () => {
        const session = parked();
        session.handle(agentNodeId, {
            kind: "resumed",
            node: node({ id: agentNodeId, role: "agent", parentId: userNodeId, status: "running", steps: [waiting] })
        });

        // The same call, running now: the server re-emits it when it picks the turn back up.
        const running: ChatStep = { ...waiting, state: "running", summary: "" };
        session.handle(agentNodeId, { kind: "tool", step: running });
        expect(session.turns.value.at(-1)!.node.steps, "one row per call, and it moved on").toEqual([running]);

        const done: ChatStep = {
            ...waiting,
            state: "done",
            summary: "created “Trip”",
            detail: "Created it.",
            seconds: 1
        };
        session.handle(agentNodeId, { kind: "tool", step: done });
        session.handle(agentNodeId, { kind: "delta", text: "Made the folder." });
        const last = session.turns.value.at(-1)!;
        expect(last.node.steps).toEqual([done]);
        expect(last.node.content, "and the answer streams in as usual").toBe("Made the folder.");
    });

    it("adopts a turn it has no live copy of, so a late frame is not dropped", () => {
        // No `resumed` at all — a window that joined mid-turn, or one whose frame was missed. The
        // node it holds is enough to start from, and the alternative is dropping the event.
        const session = parked();
        session.handle(agentNodeId, { kind: "delta", text: "Carrying on." });
        expect(session.turns.value.at(-1)!.node.content).toBe("Carrying on.");
    });
});

/**
 * Where a round's *text* goes, which is not where its answer goes (ADR 0095).
 *
 * The reported failure: "the answers the agent does in between are all rendered at the end, which
 * looks completely wrong." A turn that takes six rounds narrates most of them, that narration arrives
 * on the same stream as the answer, and appending it to the answer collected the whole commentary of
 * a turn at the bottom of the transcript — under the rail it was describing, in the place where the
 * reply goes.
 */
function call(over: Partial<Extract<ChatStep, { kind: "tool" }>> = {}): ChatStep {
    return {
        kind: "tool",
        callId: "call_1",
        tool: "search_containers",
        args: { q: "samples" },
        state: "running",
        risk: "read",
        summary: "",
        detail: "",
        ...over
    };
}

/** A conversation with a turn in flight and nothing in it yet. */
function started() {
    const session = chatSession(`${chatId}-${Math.random()}`);
    session.adopt(chat());
    session.handle(agentNodeId, {
        kind: "accepted",
        node: node({ id: userNodeId, role: "user", content: "build me a workflow" })
    });
    return session;
}

describe("what the model says between two calls", () => {
    it("is a row where it said it, and not part of the answer", () => {
        const session = started();
        session.handle(agentNodeId, { kind: "thinking", delta: "Where do samples live?" });
        session.handle(agentNodeId, { kind: "delta", text: "Found the Samples directory." });
        session.handle(agentNodeId, { kind: "tool", step: call() });

        const last = session.turns.value.at(-1)!;
        expect(last.node.steps).toEqual([
            { kind: "thinking", text: "Where do samples live?" },
            { kind: "said", text: "Found the Samples directory." },
            call()
        ]);
        expect(last.node.content, "nothing is left under the rail").toBe("");
    });

    it("keeps the rounds in the order they happened", () => {
        const session = started();
        session.handle(agentNodeId, { kind: "thinking", delta: "First." });
        session.handle(agentNodeId, { kind: "tool", step: call() });
        session.handle(agentNodeId, { kind: "thinking", delta: "Second." });
        session.handle(agentNodeId, { kind: "tool", step: call({ callId: "call_2" }) });

        expect(session.turns.value.at(-1)!.node.steps.map((step) => step.kind)).toEqual([
            "thinking",
            "tool",
            "thinking",
            "tool"
        ]);
        expect(
            (session.turns.value.at(-1)!.node.steps[0] as Extract<ChatStep, { kind: "thinking" }>).text,
            "the first round's reasoning is still first"
        ).toBe("First.");
    });

    it("keeps the last round's text as the answer, because nothing followed it", () => {
        const session = started();
        session.handle(agentNodeId, { kind: "tool", step: call({ state: "done", summary: "2 matches" }) });
        session.handle(agentNodeId, { kind: "delta", text: "There are two samples." });

        const last = session.turns.value.at(-1)!;
        expect(last.node.content).toBe("There are two samples.");
        expect(
            last.node.steps.map((step) => step.kind),
            "and it is not also a row"
        ).toEqual(["tool"]);
    });
});

/**
 * A round that broke and is being asked for again (2026-09-10).
 *
 * The server retries the request, not the turn: the rounds that finished are not run a second time.
 * What is said twice is the fragment of the round that was in flight, and this is the half that keeps
 * the reader from seeing it twice.
 */
describe("a round the server is asking for again", () => {
    it("throws away the fragment on screen, and keeps the rounds that finished", () => {
        const session = started();
        session.handle(agentNodeId, { kind: "tool", step: call({ state: "done", summary: "2 matches" }) });
        session.handle(agentNodeId, { kind: "thinking", delta: "So the workflow needs" });

        session.handle(agentNodeId, { kind: "retrying", attempt: 2 });
        session.handle(agentNodeId, { kind: "thinking", delta: "So the workflow needs three steps." });
        session.handle(agentNodeId, { kind: "delta", text: "Built it." });

        const last = session.turns.value.at(-1)!;
        expect(last.node.content, "the answer is the second attempt's, not both").toBe("Built it.");
        expect(
            last.node.steps.map((step) => step.kind),
            "the call that finished before the break is untouched, and the retried round is one row"
        ).toEqual(["tool", "thinking"]);
        expect(
            (last.node.steps[1] as Extract<ChatStep, { kind: "thinking" }>).text,
            "and it reads as the model thinking once, not stuttering"
        ).toBe("So the workflow needs three steps.");
    });

    it("leaves the transcript alone when there is no turn in flight", () => {
        // A window that joined late has nothing streaming and nothing to discard; the event must not
        // conjure a live turn for the fragments it never saw.
        const session = chatSession(`${chatId}-${Math.random()}`);
        session.adopt(chat());
        const before = session.turns.value.length;
        session.handle(agentNodeId, { kind: "retrying", attempt: 2 });
        expect(session.turns.value).toHaveLength(before);
    });
});
