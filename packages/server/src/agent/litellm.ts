import type { AgentModel } from "@note/protocol";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import { ProviderError, type LlmProvider, type LlmRequest, type LlmToolCall, type ProviderEvent } from "./provider.js";

/**
 * The LiteLLM client (D-less, but PLAN M6.1): one OpenAI-compatible endpoint in front of every model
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

/**
 * The statuses worth asking again about.
 *
 * Everything here is the gateway saying something about *itself* — busy, restarting, an upstream that
 * is not answering it either. A 400 or a 401 is the gateway saying something about the request, and
 * the same request will earn the same answer however many times it is sent.
 *
 * 429 is in the list, which is a judgement rather than an obvious call: the backoff is a second or
 * two, so a rate limit measured in minutes still fails, just after two more requests. Leaving it out
 * would make a burst of concurrent turns fail permanently on a limit that clears immediately.
 */
const askAgainStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * A broken connection, in the vocabulary the turn loop can act on.
 *
 * Measured against the institute's gateway on 2026-09-10: a vLLM backend that exits during
 * generation closes the socket without ending the chunked response, which reaches this side as
 * undici's `TypeError: terminated` with a `SocketError: other side closed` cause — a bare `curl`
 * gets the same treatment, so there is nothing on our side of the wire to fix. It arrives as a plain
 * `TypeError`, indistinguishable by type from a programming mistake, so the classification has to
 * happen here where the fetch is rather than in the loop that catches it.
 *
 * **An abort is returned unchanged.** Stopping a turn aborts the fetch on purpose, and the loop above
 * reads that as the expected end of a stopped turn; dressing it up as a transport failure would have
 * the turn retry the round a person just cancelled.
 */
function asProviderFailure(error: unknown, signal: AbortSignal): unknown {
    if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
        return error;
    }
    if (error instanceof ProviderError) {
        return error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
    return new ProviderError(`the model connection failed (${detail}${cause})`, undefined, true);
}

/** Where the request goes. LiteLLM answers on both `/chat/completions` and `/v1/chat/completions`. */
function endpoint(baseUrl: string, path: string): string {
    const base = baseUrl.replace(/\/+$/, "");
    return base.endsWith("/v1") ? `${base}${path}` : `${base}/v1${path}`;
}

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

    async *stream(request: LlmRequest): AsyncIterable<ProviderEvent> {
        const response = await this.open(request);
        if (!response.ok || !response.body) {
            const detail = await response.text().catch(() => "");
            throw new ProviderError(
                `LiteLLM answered ${response.status}${detail ? `: ${detail.slice(0, 500)}` : ""}`,
                response.status,
                askAgainStatuses.has(response.status)
            );
        }
        try {
            yield* this.read(response.body);
        } catch (error) {
            // The stream broke after the headers arrived, which is the shape the gateway's own
            // failures take: the round is lost, and asking for it again is the caller's decision.
            throw asProviderFailure(error, request.signal);
        }
    }

    /** The request itself, with a connection failure said in the same vocabulary as a broken stream. */
    private async open(request: LlmRequest): Promise<Response> {
        try {
            return await fetch(endpoint(this.config.LLM_BASE_URL, "/chat/completions"), {
                method: "POST",
                headers: { ...this.headers(), "content-type": "application/json" },
                signal: request.signal,
                body: JSON.stringify({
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
                })
            });
        } catch (error) {
            throw asProviderFailure(error, request.signal);
        }
    }

    /** One response, as provider events. Separate from {@link stream} so the failure can be caught. */
    private async *read(body: ReadableStream<Uint8Array>): AsyncIterable<ProviderEvent> {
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
                const index = fragment.index ?? position;
                const existing = calls.get(index) ?? { id: "", name: "", arguments: "" };
                calls.set(index, {
                    id: fragment.id ?? existing.id,
                    name: fragment.function?.name ?? existing.name,
                    arguments: existing.arguments + (fragment.function?.arguments ?? "")
                });
            }
        }

        if (calls.size > 0) {
            const ordered = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
            // An id is what the tool result is paired with; a provider that omitted one gets one here
            // rather than a rejected follow-up round.
            yield {
                type: "toolCalls",
                calls: ordered.map((call, index) => ({ ...call, id: call.id || `call_${index}` }))
            };
        }
    }

    private headers(): Record<string, string> {
        return this.config.LLM_API_KEY ? { authorization: `Bearer ${this.config.LLM_API_KEY}` } : {};
    }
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
