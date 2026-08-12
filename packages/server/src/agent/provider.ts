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

export interface LlmRequest {
    model: string;
    messages: LlmMessage[];
    /** Empty on the finishing round — that is how "answer now" is expressed to the model. */
    tools: LlmToolSpec[];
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
        readonly status?: number
    ) {
        super(message);
        this.name = "ProviderError";
    }
}
