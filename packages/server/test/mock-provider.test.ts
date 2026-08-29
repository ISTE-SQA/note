import { describe, expect, it } from "vitest";
import { MockProvider } from "../src/agent/mock.js";
import type { LlmMessage, LlmRequest, ProviderEvent } from "../src/agent/provider.js";

/**
 * The mock provider, on the two things about it that are not "it says something".
 *
 * It exists so the loop and the UI can be driven without a GPU, and it earns that only where it is
 * *faithful*: what it says has to arrive the way a model's words arrive, and it has to write the
 * constructs a model writes. Both of these were added because the client had a bug the mock could
 * not produce — an answer that names what it just made, streamed in pieces small enough that
 * `!embed[019ff…]{mode=link}` exists for a moment as `!embed[019ff…]`, which means something else.
 */
const root = "01a00000-0000-7000-8000-000000000001";
const made = "01a04e80-6675-7d95-ae73-0bd2ccc6d452";

function request(messages: LlmMessage[]): LlmRequest {
    return {
        model: "mock",
        messages: [{ role: "system", content: `Your own root: id=${root}` }, ...messages],
        tools: [
            { name: "create_container", description: "", parameters: {} },
            { name: "search_containers", description: "", parameters: {} }
        ],
        signal: new AbortController().signal
    };
}

async function stream(messages: LlmMessage[]): Promise<ProviderEvent[]> {
    const events: ProviderEvent[] = [];
    for await (const event of new MockProvider().stream(request(messages))) {
        events.push(event);
    }
    return events;
}

/** What a `create_container` result says, which is where the mock learns the id (`write.ts`). */
const created: LlmMessage = {
    role: "tool",
    toolCallId: "mock_create_1",
    content: `Created directory "Pokemon fun fact" with id ${made}.`
};

describe("the mock provider", () => {
    it("names what it created as a reference, the way the prompt asks a model to", async () => {
        const events = await stream([{ role: "user", content: "create Pokemon fun fact" }, created]);
        const said = events
            .filter((event) => event.type === "text")
            .map((event) => event.delta)
            .join("");
        expect(said).toContain(`!embed[${made}]{mode=link}`);
    });

    it("sends a long word in more than one piece, as a model does", async () => {
        const events = await stream([{ role: "user", content: "create Pokemon fun fact" }, created]);
        const deltas = events.filter((event) => event.type === "text").map((event) => event.delta);
        // The point of the splitting: no delta carries the whole embed, so the client is made to
        // render `!embed[019ff…]` — a complete embed with no options — on the way to the reference.
        expect(deltas.some((delta) => delta.includes("!embed["))).toBe(true);
        expect(deltas.some((delta) => delta.includes("{mode=link}"))).toBe(false);
    });

    it("still searches first when it was not asked to create anything", async () => {
        const events = await stream([{ role: "user", content: "what do I have about badgers" }]);
        expect(events.at(-1)).toMatchObject({ type: "toolCalls" });
    });
});
