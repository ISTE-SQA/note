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
        const rules = promptRules(prompt);

        if (rules.slowly && results.length === 0) {
            yield* slowly(rules.slowly[1]!, request.signal);
            return;
        }

        if (results.length === 0) {
            const scripted = scriptedCall(request, rules);
            if (scripted) {
                yield* scripted;
                return;
            }
        }

        if (results.length === 0 && canSearch && !rules.echo && !rules.remember) {
            yield* searchFirst(prompt, thinks);
            return;
        }

        if (thinks && results.length > 0) {
            yield* words("Reading what the search returned. ", "reasoning");
        }
        yield* answer(prompt, results.map((message) => message.content).join("\n"), rules);
    }
}

/** The prompts the mock recognises (see the class comment), each as its match or `null`. */
interface PromptRules {
    echo: RegExpExecArray | null;
    create: RegExpExecArray | null;
    remember: RegExpExecArray | null;
    append: RegExpExecArray | null;
    slowly: RegExpExecArray | null;
}

/** Matches the prompt against every rule at once; the stream decides which one wins. */
function promptRules(prompt: string): PromptRules {
    const echo = /^echo\s+/i.exec(prompt);
    const create = /^create\s+(.+)$/i.exec(prompt);
    // ADR 0050's memory, drivable without a model: `remember <something>` calls the operation, so
    // the browser suite can watch the document appear in the tree.
    const remember = /^remember\s+(.+)$/i.exec(prompt);
    /*
     * `append <container id> <text>` — the assistant writing into a document somebody is looking
     * at, drivable without a model.
     *
     * It exists for the same reason `create ` does: ADR 0084 lets a window take back an edit the
     * assistant made into a container it has open, and nothing the mock could do before this
     * produced one. The id comes from the prompt rather than from the system message, because the
     * test that presses Ctrl-Z is the one that made the document.
     */
    const append = /^append\s+([0-9a-f-]{36})\s+([\s\S]+)$/i.exec(prompt);

    // `slowly <text>` answers with the text a word at a time, a third of a second apart: a turn that
    // lasts long enough for a person — or a browser test — to write something while it runs.
    const slowly = /^slowly\s+(.+)$/is.exec(prompt);
    return { echo, create, remember, append, slowly };
}

/** `slowly`: the text a word at a time, 330 ms apart, until the turn is stopped. */
async function* slowly(text: string, signal: AbortSignal): AsyncIterable<ProviderEvent> {
    for (const word of text.split(/(?<=\s)/)) {
        if (signal.aborted) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 330));
        yield { type: "text", delta: word };
    }
}

/**
 * The tool call a first round of `remember`, `append` or `create` makes, when the tool is on offer —
 * or nothing, and the stream goes on to its other rules.
 */
function scriptedCall(request: LlmRequest, rules: PromptRules): ProviderEvent[] | undefined {
    const { create, remember, append } = rules;
    if (remember && request.tools.some((tool) => tool.name === "remember")) {
        return [
            {
                type: "toolCalls",
                calls: [
                    {
                        id: "mock_remember_1",
                        name: "remember",
                        arguments: JSON.stringify({ text: remember[1]!.trim() })
                    }
                ]
            }
        ];
    }

    if (append && request.tools.some((tool) => tool.name === "edit_container")) {
        return [
            {
                type: "toolCalls",
                calls: [
                    {
                        id: "mock_append_1",
                        name: "edit_container",
                        arguments: JSON.stringify({
                            containerId: append[1],
                            fields: { append: append[2]!.trim() }
                        })
                    }
                ]
            }
        ];
    }

    if (create && request.tools.some((tool) => tool.name === "create_container")) {
        // The root's id is in the system message the runtime already assembles (`rootsBlock`),
        // which is the only place the mock can learn a real container id from — it has no API
        // client and must not grow one.
        const root = /id=([0-9a-f-]{36})/i.exec(request.messages[0]?.content ?? "");
        if (root) {
            return [
                // Named before its arguments, the way a streaming model announces a call it is still
                // writing — so the row that says what is coming has something exercising it.
                { type: "toolStart", id: "mock_create_1", name: "create_container" },
                {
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
                }
            ];
        }
    }
    return undefined;
}

/** The default first round: a word of narration, then a search for the prompt's keywords. */
function* searchFirst(prompt: string, thinks: boolean): Generator<ProviderEvent> {
    if (thinks) {
        yield* words("The mock provider always searches once before answering. ", "reasoning");
    }
    // Said *before* a call, which is the shape ADR 0074 is about: text from a round that ends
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
}

/** The answering round: the echo, or what the tool results said, signed as the mock's. */
function* answer(prompt: string, found: string, rules: PromptRules): Generator<ProviderEvent> {
    const { echo, create, remember } = rules;
    if (echo) {
        yield* words(prompt.slice(echo[0].length), "text");
        return;
    }

    /*
     * The id of what was just created, read back out of the tool's own result — the only way the
     * mock can learn one, as with the root above.
     *
     * It is named the way `prompt.ts` asks a model to name what it made: a reference, in the
     * middle of a sentence. That construct is the one whose *half-written* form means something
     * else — `!embed[019ff…]` with no options yet is the whole container, drawn full width — so a
     * mock that never wrote one left the path that has to survive being rendered token by token
     * with nothing exercising it.
     */
    const made = create ? /with id ([0-9a-f-]{36})/i.exec(found)?.[1] : undefined;
    // "Here is what the search found" is wrong for a round that did not search — an approval that
    // was declined, or a container that was created — and a mock that misreports what it just did
    // is a mock that makes a screenshot of a real bug look normal.
    const body = !found.trim()
        ? `Nothing in your containers matched **${keywords(prompt)}**.\n`
        : create || remember
          ? `${found}\n${made ? `\nIt is here: !embed[${made}]{mode=link}, in your own root.\n` : ""}`
          : `Here is what the search found for **${keywords(prompt)}**:\n\n${found}\n`;
    yield* words(`${body}\n_Answered by the mock provider — no language model was involved._`, "text");
}

/** The prompt reduced to something worth putting in a full-text query. */
function keywords(prompt: string): string {
    const cleaned = prompt.replace(/[^\p{L}\p{N}\s]/gu, " ").trim();
    return cleaned.split(/\s+/).slice(0, 8).join(" ") || "note";
}

/** Streams a string the way a model would, so the client's incremental rendering is exercised. */
function* words(text: string, type: "text" | "reasoning"): Generator<ProviderEvent> {
    for (const chunk of text.split(/(?<=\s)/)) {
        for (const piece of pieces(chunk)) {
            yield type === "text" ? { type: "text", delta: piece } : { type: "reasoning", delta: piece };
        }
    }
}

/** How much of a long word arrives at once. A model's tokens are shorter than its words. */
const tokenish = 12;

/**
 * A word, in the pieces a model would send it in.
 *
 * Whole words were close enough until the mock started writing embeds. `!embed[019ff…]{mode=link}`
 * has no space in it, so a mock that emitted it in one delta never produced the state the renderer
 * has to survive — `!embed[019ff…]`, a *complete* embed with no options, which means the container
 * itself rather than a chip. That is the state that put a whole workflow canvas in the middle of an
 * answer until the page was reloaded, and nothing below the browser could see it happen.
 */
function* pieces(chunk: string): Generator<string> {
    for (let at = 0; at < chunk.length; at += tokenish) {
        yield chunk.slice(at, at + tokenish);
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
