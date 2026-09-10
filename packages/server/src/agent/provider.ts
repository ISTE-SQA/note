import type { AgentModel } from "@note/protocol";

/**
 * What the agent needs from a language model, and nothing more (Note.md §8.1, PLAN M6.1).
 *
 * All model traffic goes through **LiteLLM** in a real deployment; this interface exists so that the
 * turn loop never learns that. Two implementations ship: {@link MockProvider}, which is the
 * development default because a laptop has no GPU and the end-to-end suite must not need one, and the
 * LiteLLM client. Anything else — a direct Anthropic client, a local llama.cpp — is a third file and
 * no change anywhere above.
 *
 * The shape is OpenAI's chat-completions vocabulary rather than something of our own. That is a
 * deliberate non-invention: it is what LiteLLM normalises *to*, so a translation layer here would be
 * a translation away from the wire format and straight back to it.
 */

export interface LlmToolCall {
    /** The provider's id for this call. Echoed back on the tool result so the model can pair them. */
    id: string;
    name: string;
    /** JSON, as the model produced it — including when that is not valid JSON. */
    arguments: string;
}

export interface LlmMessage {
    role: "system" | "user" | "assistant" | "tool";
    content: string;
    /** Assistant turns that called tools. */
    toolCalls?: LlmToolCall[];
    /** Tool results: which call this answers. */
    toolCallId?: string;
}

export interface LlmToolSpec {
    name: string;
    description: string;
    /** JSON Schema for the arguments object. */
    parameters: Record<string, unknown>;
}

/**
 * A JSON Schema the answer must fit (ADR 0037's `analyze`, PLAN M10 item 8).
 *
 * Structured output rather than "reply with JSON" in the prompt, because the difference is whether
 * the shape is *guaranteed*: a workflow branches on a field, and a model that returned prose that
 * round would take the graph down a path nobody drew. LiteLLM exposes the provider's own constrained
 * decoding for this; the wire name is `response_format`.
 *
 * Never combined with tools. A constrained answer and a tool call are two different things for a
 * model to emit in one round, and `analyze` is deliberately the node that calls nothing.
 */
export interface LlmResponseFormat {
    /** A name for the shape. Some providers require one; it is not shown to anybody. */
    name: string;
    schema: Record<string, unknown>;
}

export interface LlmRequest {
    model: string;
    messages: LlmMessage[];
    /** Empty on the finishing round — that is how "answer now" is expressed to the model. */
    tools: LlmToolSpec[];
    /** When set, the answer is constrained to this shape and no tools are offered. */
    responseFormat?: LlmResponseFormat;
    signal: AbortSignal;
}

/**
 * One round's output, as it arrives. `reasoning` is kept apart from `text` because §8.1 shows
 * thinking as its own block; a provider that has no separate reasoning stream simply never emits it.
 */
export type ProviderEvent =
    | { type: "reasoning"; delta: string }
    | { type: "text"; delta: string }
    | { type: "toolCalls"; calls: LlmToolCall[] };

export interface LlmProvider {
    readonly name: "mock" | "litellm";
    /** For the model selector. May hit the provider; the route caches nothing yet. */
    models(): Promise<AgentModel[]>;
    /** What a chat with no model of its own uses. */
    defaultModel(): string;
    stream(request: LlmRequest): AsyncIterable<ProviderEvent>;
}

/** Thrown when the provider itself is the problem — unreachable, misconfigured, out of quota. */
export class ProviderError extends Error {
    constructor(
        message: string,
        readonly status?: number,
        /**
         * Whether asking for the same round again could plausibly answer differently.
         *
         * The distinction is about *where* the failure is, not how bad it is. A gateway that dropped
         * the connection, a backend that exited mid-generation, a 503 from a proxy whose upstream is
         * restarting — none of those say anything about the request, so the same request may well
         * succeed a second later. A 400 for a malformed tool schema or a 401 for a dead key says
         * everything about the request, and asking again is a slower way to fail.
         *
         * Defaults to false: a provider that has not thought about which of its errors are transient
         * should not have the turn loop guessing on its behalf.
         */
        readonly retryable = false
    ) {
        super(message);
        this.name = "ProviderError";
    }
}
