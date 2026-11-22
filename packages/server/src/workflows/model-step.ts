import { ProviderError, type LlmProvider, type LlmRequest, type ProviderEvent } from "../agent/provider.js";

/**
 * How long a workflow's model step waits, and how often it asks again (ADR 0149).
 *
 * The step used to have one number: two minutes for the whole answer, wall clock. That is the wrong
 * shape for the failure it met in production. A model that is **loading** says nothing for minutes
 * and then answers quickly; a model that is **thinking** streams reasoning the whole time and may
 * take far longer than two minutes while making steady progress. One wall-clock limit cuts off the
 * first and has to be absurdly long to spare the second.
 *
 * So there are three, and each answers a different question:
 *
 *  - `firstOutputMs` — has the model started at all? Loading a cold deployment is most of this.
 *  - `stallMs` — once it has started, has it gone quiet? Reasoning counts as saying something.
 *  - `attemptMs` — however steadily it streams, one attempt ends here. A workflow holds a worker
 *    while it waits (`WORKER_CONCURRENCY`, 4 by default), and nobody is watching to press stop.
 *
 * **Why these numbers are not larger.** A gateway that accepts connections and never answers costs
 * `firstOutputMs` per attempt, per run, on a shared worker. Three attempts at five minutes is a
 * quarter of an hour for one mail, and a burst of mail during an outage can occupy every worker —
 * which is the chat's queue too. Raise them knowing that.
 */
export interface ModelStepLimits {
    firstOutputMs: number;
    stallMs: number;
    attemptMs: number;
    /** The pause before each retry. Its length is the number of retries. */
    retryDelaysMs: readonly number[];
}

export const modelStepLimits: ModelStepLimits = {
    firstOutputMs: 5 * 60_000,
    stallMs: 2 * 60_000,
    attemptMs: 15 * 60_000,
    retryDelaysMs: [10_000, 30_000]
};

/** A limit in {@link ModelStepLimits} ran out. Its message is the sentence the run history shows. */
export class ModelTimeout extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ModelTimeout";
    }
}

/** "5 minutes", "90 seconds" — the limits are read by a person looking at a failed run. */
export function duration(ms: number): string {
    if (ms >= 60_000 && ms % 60_000 === 0) {
        const minutes = ms / 60_000;
        return `${minutes} minute${minutes === 1 ? "" : "s"}`;
    }
    const seconds = Math.max(1, Math.round(ms / 1000));
    return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

/**
 * One model call that gives up when the model stops making progress, not at a fixed time.
 *
 * `attempt` is the outer signal — the attempt's own cap — and aborting it ends this stream too, with
 * its reason. What this throws on a limit is always a {@link ModelTimeout}, never the bare
 * `AbortError` a fetch rejects with: "This operation was aborted" is what the production run showed,
 * and it said nothing about which limit, or that there was one.
 */
export async function* streamWatched(
    provider: LlmProvider,
    request: Omit<LlmRequest, "signal">,
    limits: Pick<ModelStepLimits, "firstOutputMs" | "stallMs">,
    attempt: AbortSignal
): AsyncIterable<ProviderEvent> {
    if (attempt.aborted) {
        throw attempt.reason;
    }
    const controller = new AbortController();
    const follow = () => controller.abort(attempt.reason);
    attempt.addEventListener("abort", follow, { once: true });

    const give = (ms: number, sentence: string) => setTimeout(() => controller.abort(new ModelTimeout(sentence)), ms);
    let timer = give(
        limits.firstOutputMs,
        `The model did not start answering within ${duration(limits.firstOutputMs)}.`
    );

    try {
        for await (const event of provider.stream({ ...request, signal: controller.signal })) {
            clearTimeout(timer);
            timer = give(limits.stallMs, `The model stopped answering for ${duration(limits.stallMs)}.`);
            yield event;
        }
    } catch (error) {
        // A fetch aborted with a reason usually rejects with that reason, but a body stream cut
        // mid-read does not always — so the signal is the authority on why it stopped.
        throw controller.signal.aborted ? controller.signal.reason : error;
    } finally {
        clearTimeout(timer);
        attempt.removeEventListener("abort", follow);
    }
    // A provider may notice the abort and simply return (the mock does). That is not an answer.
    if (controller.signal.aborted) {
        throw controller.signal.reason;
    }
}

/**
 * Whether asking the same model the same thing again could come out differently.
 *
 * Everything is worth another try **except a request the provider refused as such**: a 400 for an
 * unknown model or a schema it will not accept, a 401 for a key, a 404. Those fail identically three
 * times and only delay the run's answer. A 408, a 429 and every 5xx are the gateway or the backend
 * being busy, which is exactly what a retry a few seconds later is for; and anything that is not a
 * `ProviderError` at all is the connection — `fetch failed`, `terminated`, a timeout of our own.
 */
export function worthRetrying(error: unknown): boolean {
    if (error instanceof ProviderError && error.status !== undefined) {
        return error.status === 408 || error.status === 429 || error.status >= 500;
    }
    return true;
}

/** A promise that resolves after `ms` milliseconds. */
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
