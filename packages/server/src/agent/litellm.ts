import type { AgentModel } from "@note/protocol";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import { ProviderError, type LlmProvider, type LlmRequest, type LlmToolCall, type ProviderEvent } from "./provider.js";

/**
 * The LiteLLM client (M6.1): one OpenAI-compatible endpoint in front of every model
 * the instance is allowed to use, with the key management, budgets and routing on its side of the
 * wire. The platform holds one base URL and one key and never learns which vendor answered.
 *
 * Streaming is server-sent events over `POST /v1/chat/completions`. Two things about that format are
 * worth stating because both have caught people out:
 *
 *  - **Tool calls arrive in fragments.** A call's name comes in one delta and its arguments in a dozen
 *    more, keyed by an `index` that is stable only within one response. They are accumulated here and
 *    emitted once, whole, at the end of the round — a half-parsed argument object is not something the
 *    turn loop should ever be able to see.
 *  - **Reasoning is out of band.** Models that expose their thinking put it in `reasoning_content` (or
 *    `reasoning`), beside `content` rather than inside it. Both are read; a provider that emits
 *    neither simply produces no thinking block.
 */

/** Where the request goes. LiteLLM answers on both `/chat/completions` and `/v1/chat/completions`. */
function endpoint(baseUrl: string, path: string): string {
    const base = baseUrl.replace(/\/+$/, "");
    return base.endsWith("/v1") ? `${base}${path}` : `${base}/v1${path}`;
}

/** The part of one streamed chunk this client reads. */
interface StreamChoiceDelta {
    content?: string | null;
    reasoning_content?: string | null;
    reasoning?: string | null;
    tool_calls?: {
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
    }[];
}

/** The provider in front of a LiteLLM gateway: model listing and streamed completions. */
export class LiteLlmProvider implements LlmProvider {
    readonly name = "litellm" as const;

    constructor(
        private readonly config: Config,
        private readonly log: Logger
    ) {}

    defaultModel(): string {
        return this.config.LLM_MODEL;
    }

    /**
     * `GET /v1/models`, which LiteLLM answers with whatever the key is scoped to. `LLM_MODELS` narrows
     * that to a curated list when an instance wants one, and stands in entirely when the proxy is not
     * reachable — a model selector that empties itself because a health check blipped is worse than
     * one that offers the configured default.
     */
    async models(): Promise<AgentModel[]> {
        const configured = this.config.LLM_MODELS;
        if (configured.length > 0) {
            return configured.map((id) => ({ id, label: id, isDefault: id === this.defaultModel() }));
        }
        try {
            const response = await fetch(endpoint(this.config.LLM_BASE_URL, "/models"), {
                headers: this.headers(),
                signal: AbortSignal.timeout(5000)
            });
            if (!response.ok) {
                throw new ProviderError(`LiteLLM answered ${response.status}`, response.status);
            }
            const body = (await response.json()) as { data?: { id?: string }[] };
            const ids = (body.data ?? []).map((entry) => entry.id).filter((id): id is string => Boolean(id));
            const known = ids.length > 0 ? ids : [this.defaultModel()];
            return known.map((id) => ({ id, label: id, isDefault: id === this.defaultModel() }));
        } catch (error) {
            this.log.warn({ err: error }, "could not list models from LiteLLM");
            return [{ id: this.defaultModel(), label: this.defaultModel(), isDefault: true }];
        }
    }

    /**
     * Whether a request may name this model (security review 2026-12-14 L21).
     *
     * The model was sent as given: a chat's model and a turn's are both strings a client chose, and
     * `LLM_MODELS` narrowed only what the selector *offered*. Where an instance names its models, a
     * request for anything else is refused before it leaves — the list, the default and the title
     * model. Where it names none, the gateway's own key scope is the list and the gateway enforces it.
     */
    accepts(model: string): boolean {
        const configured = this.config.LLM_MODELS;
        if (configured.length === 0) {
            return true;
        }
        const title = this.config.LLM_TITLE_MODEL;
        return configured.includes(model) || model === this.defaultModel() || (title !== "" && model === title);
    }

    /**
     * The completion request sent, and its body once the gateway has said yes. Refuses a model the
     * instance does not offer ({@link accepts}) before anything leaves, and a gateway's refusal with
     * the first of what it said.
     */
    private async open(request: LlmRequest): Promise<ReadableStream<Uint8Array>> {
        if (!this.accepts(request.model)) {
            throw new ProviderError(`The model “${request.model.slice(0, 200)}” is not offered on this instance`, 400);
        }
        const response = await fetch(endpoint(this.config.LLM_BASE_URL, "/chat/completions"), {
            method: "POST",
            headers: { ...this.headers(), "content-type": "application/json" },
            signal: request.signal,
            body: JSON.stringify(completionRequest(request))
        });

        if (!response.ok || !response.body) {
            const detail = await response.text().catch(() => "");
            throw new ProviderError(
                `LiteLLM answered ${response.status}${detail ? `: ${detail.slice(0, 500)}` : ""}`,
                response.status
            );
        }
        return response.body;
    }

    async *stream(request: LlmRequest): AsyncIterable<ProviderEvent> {
        const body = await this.open(request);
        /** Accumulated tool calls, keyed by the `index` the deltas carry. */
        const calls = new Map<number, LlmToolCall>();
        for await (const data of sse(body)) {
            if (data === "[DONE]") {
                break;
            }
            let parsed: { choices?: { delta?: StreamChoiceDelta }[] };
            try {
                parsed = JSON.parse(data);
            } catch {
                this.log.debug({ data: data.slice(0, 200) }, "skipped a malformed SSE payload");
                continue;
            }
            const delta = parsed.choices?.[0]?.delta;
            if (!delta) {
                continue;
            }
            const reasoning = delta.reasoning_content ?? delta.reasoning;
            if (reasoning) {
                yield { type: "reasoning", delta: reasoning };
            }
            if (delta.content) {
                yield { type: "text", delta: delta.content };
            }
            for (const [position, fragment] of (delta.tool_calls ?? []).entries()) {
                const started = mergeToolFragment(calls, fragment, position);
                if (started) {
                    yield started;
                }
            }
        }

        if (calls.size > 0) {
            yield finishedCalls(calls);
        }
    }

    private headers(): Record<string, string> {
        return this.config.LLM_API_KEY ? { authorization: `Bearer ${this.config.LLM_API_KEY}` } : {};
    }
}

/** The OpenAI-compatible `/chat/completions` body for one request, always streamed. */
function completionRequest(request: LlmRequest): Record<string, unknown> {
    return {
        model: request.model,
        stream: true,
        messages: request.messages.map((message) => ({
            role: message.role,
            content: message.content,
            ...(message.toolCalls
                ? {
                      tool_calls: message.toolCalls.map((call) => ({
                          id: call.id,
                          type: "function",
                          function: { name: call.name, arguments: call.arguments }
                      }))
                  }
                : {}),
            ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {})
        })),
        ...(request.tools.length > 0
            ? {
                  tools: request.tools.map((tool) => ({
                      type: "function",
                      function: {
                          name: tool.name,
                          description: tool.description,
                          parameters: tool.parameters
                      }
                  })),
                  tool_choice: "auto"
              }
            : {}),
        /*
         * `strict: true` is what turns "please answer in this shape" into a decoding
         * constraint. A gateway or a model that does not support it answers 400 rather than
         * quietly producing prose, which is the failure worth having: `analyze` parses what
         * comes back and a graph branches on it, so a silently unconstrained answer would be
         * a wrong path taken rather than an error reported.
         */
        ...(request.responseFormat
            ? {
                  response_format: {
                      type: "json_schema",
                      json_schema: {
                          name: request.responseFormat.name,
                          schema: request.responseFormat.schema,
                          strict: true
                      }
                  }
              }
            : {})
    };
}

/**
 * Folds one tool-call fragment into the calls accumulated so far. Answers the `toolStart` to emit when
 * this fragment is the one that names its call.
 */
function mergeToolFragment(
    calls: Map<number, LlmToolCall>,
    fragment: NonNullable<StreamChoiceDelta["tool_calls"]>[number],
    position: number
): ProviderEvent | undefined {
    const index = fragment.index ?? position;
    const existing = calls.get(index) ?? { id: "", name: "", arguments: "" };
    const next = {
        id: fragment.id ?? existing.id,
        name: fragment.function?.name ?? existing.name,
        arguments: existing.arguments + (fragment.function?.arguments ?? "")
    };
    calls.set(index, next);
    // Said the moment the name is known, which is the first fragment on every server this
    // has met — see `toolStart`. The fallback id is the one the finished call gets below.
    if (!existing.name && next.name) {
        return { type: "toolStart", id: next.id || `call_${index}`, name: next.name };
    }
    return undefined;
}

/** The round's accumulated tool calls, whole, in the order of their `index`, each with an id. */
function finishedCalls(calls: Map<number, LlmToolCall>): ProviderEvent {
    const ordered = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
    // An id is what the tool result is paired with; a provider that omitted one gets one here
    // rather than a rejected follow-up round.
    return {
        type: "toolCalls",
        calls: ordered.map((call, index) => ({ ...call, id: call.id || `call_${index}` }))
    };
}

/**
 * Server-sent events as the payload strings of `data:` lines.
 *
 * Written out rather than pulled in: the body is a byte stream, events are separated by a blank line,
 * and a chunk boundary lands mid-event often enough that "split on \n\n" without a carry buffer works
 * in development and drops tokens under load.
 */
async function* sse(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            buffer += decoder.decode(value, { stream: true });
            let boundary = buffer.indexOf("\n\n");
            while (boundary !== -1) {
                const event = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);
                const payload = event
                    .split("\n")
                    .filter((line) => line.startsWith("data:"))
                    .map((line) => line.slice(5).trim())
                    .join("\n");
                if (payload) {
                    yield payload;
                }
                boundary = buffer.indexOf("\n\n");
            }
        }
    } finally {
        reader.releaseLock();
    }
}
