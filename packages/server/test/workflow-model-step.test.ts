import { describe, expect, it } from "vitest";
import { ProviderError, type LlmProvider, type LlmRequest, type ProviderEvent } from "../src/agent/provider.js";
import { duration, ModelTimeout, streamWatched, worthRetrying } from "../src/workflows/model-step.js";

/**
 * The limits a workflow's model step waits under (ADR 0166), with a provider that does exactly what
 * each case needs and milliseconds where production has minutes.
 *
 * The production failure was a model step cut off at a fixed two minutes with "This operation was
 * aborted". What these pin is the replacement: a model may take long to *start* and long to *finish*
 * as long as it keeps talking, and when a limit does run out the error names the limit.
 */

const request: Omit<LlmRequest, "signal"> = { model: "m", messages: [{ role: "user", content: "hi" }], tools: [] };
const limits = { firstOutputMs: 60, stallMs: 60 };

/** Waits for the abort and rejects with its reason, the way a real fetch does. */
const hang = (signal: AbortSignal) =>
    new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function provider(stream: (request: LlmRequest) => AsyncIterable<ProviderEvent>): LlmProvider {
    return { name: "mock", models: async () => [], defaultModel: () => "m", stream };
}

async function drain(events: AsyncIterable<ProviderEvent>): Promise<string> {
    let text = "";
    for await (const event of events) {
        if (event.type === "text") {
            text += event.delta;
        }
    }
    return text;
}

describe("a model step waits for a model that is making progress", () => {
    it("names the limit when the model never starts", async () => {
        const silent = provider(async function* (req) {
            yield* [];
            await hang(req.signal);
        });
        const failure = drain(streamWatched(silent, request, limits, new AbortController().signal));
        await expect(failure).rejects.toBeInstanceOf(ModelTimeout);
        await expect(failure).rejects.toThrow("The model did not start answering within 1 second.");
    });

    it("names the limit when the model starts and then goes quiet", async () => {
        const stalls = provider(async function* (req) {
            yield { type: "reasoning", delta: "thinking" };
            await hang(req.signal);
        });
        await expect(drain(streamWatched(stalls, request, limits, new AbortController().signal))).rejects.toThrow(
            /stopped answering/
        );
    });

    it("lets a steady stream run far past any one limit", async () => {
        // Ten events 30ms apart is 300ms, five times either limit — and never quiet for 60ms.
        const steady = provider(async function* () {
            for (let index = 0; index < 10; index += 1) {
                await wait(30);
                // Reasoning keeps it alive as well as text does: a thinking model is not a stalled one.
                yield index % 2 === 0 ? { type: "reasoning", delta: "…" } : { type: "text", delta: String(index) };
            }
        });
        await expect(drain(streamWatched(steady, request, limits, new AbortController().signal))).resolves.toBe(
            "13579"
        );
    });

    it("waits for a slow start when the first-output limit allows it", async () => {
        // The production case: a model loading says nothing for a long time, then answers at once.
        const loading = provider(async function* () {
            await wait(150);
            yield { type: "text", delta: "loaded" };
        });
        const patient = { firstOutputMs: 400, stallMs: 50 };
        await expect(drain(streamWatched(loading, request, patient, new AbortController().signal))).resolves.toBe(
            "loaded"
        );
    });

    it("does not take a provider that returns quietly on abort for an answer", async () => {
        // The mock notices an abort and returns rather than throwing. An empty answer would read as
        // "the model said nothing", which is not what happened.
        const quits = provider(async function* (req) {
            yield* [];
            await new Promise((resolve) => req.signal.addEventListener("abort", resolve, { once: true }));
        });
        await expect(drain(streamWatched(quits, request, limits, new AbortController().signal))).rejects.toBeInstanceOf(
            ModelTimeout
        );
    });

    it("stops when the attempt it belongs to is cut off, with the attempt's reason", async () => {
        const silent = provider(async function* (req) {
            yield* [];
            await hang(req.signal);
        });
        const attempt = new AbortController();
        setTimeout(() => attempt.abort(new ModelTimeout("The model did not finish within 15 minutes.")), 10);
        await expect(
            drain(streamWatched(silent, request, { firstOutputMs: 10_000, stallMs: 10_000 }, attempt.signal))
        ).rejects.toThrow("did not finish within 15 minutes");
    });
});

describe("what is worth asking again", () => {
    it("retries the gateway being busy or gone, and the connection", () => {
        expect(worthRetrying(new ProviderError("LiteLLM answered 503", 503))).toBe(true);
        expect(worthRetrying(new ProviderError("LiteLLM answered 429", 429))).toBe(true);
        expect(worthRetrying(new ProviderError("LiteLLM answered 408", 408))).toBe(true);
        expect(worthRetrying(new TypeError("fetch failed"))).toBe(true);
        expect(worthRetrying(new ModelTimeout("The model did not start answering within 5 minutes."))).toBe(true);
    });

    it("does not retry a request the provider refused as such", () => {
        // An unknown model or a bad key fails the same way three times and only delays the answer.
        expect(worthRetrying(new ProviderError("LiteLLM answered 400", 400))).toBe(false);
        expect(worthRetrying(new ProviderError("LiteLLM answered 401", 401))).toBe(false);
        expect(worthRetrying(new ProviderError("LiteLLM answered 404", 404))).toBe(false);
    });

    it("says a limit the way a person reads it", () => {
        expect(duration(5 * 60_000)).toBe("5 minutes");
        expect(duration(60_000)).toBe("1 minute");
        expect(duration(90_000)).toBe("90 seconds");
    });
});
