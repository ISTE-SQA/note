import type { AgentModel } from "@note/protocol";
import type { LlmProvider, LlmRequest, ProviderEvent } from "./provider.js";

/**
 * The development default (PLAN M6.1): a provider that answers without a model behind it.
 *
 * It exists for two reasons and is scoped to exactly those. A laptop has no GPU, and the end-to-end
 * suite must be able to assert that a turn streams, calls a tool and settles into the transcript
 * without a network call to anywhere. What it is emphatically *not* is a simulation of a language
 * model — it does not paraphrase, summarise or reason, and everything it says makes clear which
 * provider is talking, so nobody mistakes a mock answer for a real one in a screenshot.
 *
 * The rules, deliberately few:
 *
 *  - a prompt beginning with `echo ` is answered with the rest of the line, no tools;
 *  - a prompt beginning with `create ` makes a directory of that name in the user's own root;
 *  - otherwise the first round searches for the prompt, and the second answers from the hits.
 *
 * That is enough to exercise the whole loop — reasoning block, tool round, streamed answer — which is
 * what the UI is being built against.
 *
 * The `create ` rule exists for one reason: since ADR 0035 a call that *changes* something can stop
 * and wait for a person, and nothing the mock could do before this went anywhere near that path. A
 * provider that only ever searches cannot exercise an approval dialog, and an approval dialog nothing
 * exercises is one that is broken the first time somebody needs it.
 */
export class MockProvider implements LlmProvider {
    readonly name = "mock" as const;

    defaultModel(): string {
        return "mock";
    }

    async models(): Promise<AgentModel[]> {
        return [
            { id: "mock", label: "Mock (no model)", isDefault: true },
            { id: "mock-fast", label: "Mock, without thinking", isDefault: false }
        ];
    }

    async *stream(request: LlmRequest): AsyncIterable<ProviderEvent> {
        if (request.responseFormat) {
            yield { type: "text", delta: JSON.stringify(fillSchema(request.responseFormat.schema, request)) };
            return;
        }
        const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
        const prompt = lastUser?.content.trim() ?? "";
        const results = request.messages.filter((message) => message.role === "tool");
        const thinks = request.model !== "mock-fast";

        // The finishing round has no tools, which is also how "answer now" reaches a provider.
        const canSearch = request.tools.some((tool) => tool.name === "search_containers");
        const echo = /^echo\s+/i.exec(prompt);
        const create = /^create\s+(.+)$/i.exec(prompt);
        // ADR 0050's memory, drivable without a model: `remember <something>` calls the operation, so
        // the browser suite can watch the document appear in the tree.
        const remember = /^remember\s+(.+)$/i.exec(prompt);

        if (results.length === 0 && remember && request.tools.some((tool) => tool.name === "remember")) {
            yield {
                type: "toolCalls",
                calls: [
                    {
                        id: "mock_remember_1",
                        name: "remember",
                        arguments: JSON.stringify({ text: remember[1]!.trim() })
                    }
                ]
            };
            return;
        }

        if (results.length === 0 && create && request.tools.some((tool) => tool.name === "create_container")) {
            // The root's id is in the system message the runtime already assembles (`rootsBlock`),
            // which is the only place the mock can learn a real container id from — it has no API
            // client and must not grow one.
            const root = /id=([0-9a-f-]{36})/i.exec(request.messages[0]?.content ?? "");
            if (root) {
                yield {
                    type: "toolCalls",
                    calls: [
                        {
                            id: "mock_create_1",
                            name: "create_container",
                            arguments: JSON.stringify({
                                parentId: root[1],
                                type: "directory",
                                title: create[1]!.trim()
                            })
                        }
                    ]
                };
                return;
            }
        }

        if (results.length === 0 && canSearch && !echo && !remember) {
            if (thinks) {
                yield* words("The mock provider always searches once before answering. ", "reasoning");
            }
            // Said *before* a call, which is the shape ADR 0095 is about: text from a round that ends
            // in a tool call is narration and belongs on the rail, not appended to the answer. A real
            // model does this in most rounds; a mock that never did left the whole path untested.
            yield* words("Let me look for that first. ", "text");
            yield {
                type: "toolCalls",
                calls: [
                    {
                        id: "mock_search_1",
                        name: "search_containers",
                        arguments: JSON.stringify({ q: keywords(prompt) })
                    }
                ]
            };
            return;
        }

        if (thinks && results.length > 0) {
            yield* words("Reading what the search returned. ", "reasoning");
        }

        if (echo) {
            yield* words(prompt.slice(echo[0].length), "text");
            return;
        }

        const found = results.map((message) => message.content).join("\n");
        // "Here is what the search found" is wrong for a round that did not search — an approval that
        // was declined, or a container that was created — and a mock that misreports what it just did
        // is a mock that makes a screenshot of a real bug look normal.
        const body = !found.trim()
            ? `Nothing in your containers matched **${keywords(prompt)}**.\n`
            : create || remember
              ? `${found}\n`
              : `Here is what the search found for **${keywords(prompt)}**:\n\n${found}\n`;
        yield* words(`${body}\n_Answered by the mock provider — no language model was involved._`, "text");
    }
}

/** The prompt reduced to something worth putting in a full-text query. */
function keywords(prompt: string): string {
    const cleaned = prompt.replace(/[^\p{L}\p{N}\s]/gu, " ").trim();
    return cleaned.split(/\s+/).slice(0, 8).join(" ") || "note";
}

/** Streams a string the way a model would, so the client's incremental rendering is exercised. */
function* words(text: string, type: "text" | "reasoning"): Generator<ProviderEvent> {
    for (const chunk of text.split(/(?<=\s)/)) {
        if (chunk) {
            yield type === "text" ? { type: "text", delta: chunk } : { type: "reasoning", delta: chunk };
        }
    }
}

/**
 * A deterministic object of the shape `analyze` asked for (ADR 0037).
 *
 * The rule that matters is the first one: a **string** field is filled with the first line of what
 * the node was given, not with a fixed word. That is what makes the mock exercise the thing the node
 * is for — a graph that files a summary under a title derived from the mail ends up with the mail's
 * own text in the document, so an end-to-end test can assert that the value travelled the whole way
 * rather than that some string arrived. Everything else is the empty value of its type.
 *
 * It is not a model and does not pretend to be one: nothing here summarises, and the answer for a
 * long input is its first line, which is visibly the mock's answer in any screenshot.
 */
function fillSchema(schema: Record<string, unknown>, request: LlmRequest): unknown {
    const input = [...request.messages].reverse().find((message) => message.role === "user")?.content ?? "";
    const firstLine =
        input
            .split("\n")
            .find((line) => line.trim().length > 0)
            ?.trim() ?? "";
    return fill(schema, firstLine, 0);
}

function fill(schema: Record<string, unknown>, sample: string, depth: number): unknown {
    if (depth > 6) {
        return null;
    }
    const enumerated = schema.enum;
    if (Array.isArray(enumerated) && enumerated.length > 0) {
        return enumerated[0];
    }
    switch (schema.type) {
        case "string":
            return sample.slice(0, 200);
        case "number":
        case "integer":
            return 0;
        case "boolean":
            return true;
        case "array": {
            const items = schema.items;
            return items !== null && typeof items === "object" && !Array.isArray(items)
                ? [fill(items as Record<string, unknown>, sample, depth + 1)]
                : [];
        }
        case "object":
        default: {
            const properties = schema.properties;
            if (properties === null || typeof properties !== "object" || Array.isArray(properties)) {
                return {};
            }
            return Object.fromEntries(
                Object.entries(properties as Record<string, Record<string, unknown>>).map(([name, property]) => [
                    name,
                    fill(property, sample, depth + 1)
                ])
            );
        }
    }
}
