# 0149 — A chat turn does not retry a broken model call; a workflow model step waits, retries, and can fail somewhere

- **Status:** accepted
- **Date:** 2026-09-10
- **Revised:** 2026-09-15
- **Absorbs:** 0150, 0166
- **Related:** [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md), [0074](0074-a-turn-is-drawn-as-it-happened-and-can-be-steered.md), [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md)

## Context

Model calls fail in two places with different people watching.

**A chat turn** streams to a person who is looking at it ([0074](0074-a-turn-is-drawn-as-it-happened-and-can-be-steered.md)). In September 2026 the
LiteLLM proxy at `llm.example.org:4000` was restarted by a cron every five minutes, at
four seconds past, for 21–31 seconds; a streaming client learnt of it about ten seconds late. Any
request in flight died — undici `TypeError: terminated` (`SocketError: other side closed`) on
`qwen-38-27B`, `500 upstream command exited prematurely` on `qwen-35-122B` — and a four-minute turn
failed roughly four times in five, losing every completed tool call to one FIN. A retry was added the
same morning and removed that evening when the cron was fixed: 1339 TCP connects over 16 minutes
across four boundaries failed zero times, Ollama's one-second stall at `:04` was gone with it, and a
238-second turn completed with no retry firing.

**A workflow model step** runs unattended. A production graph — mail received → read → "Spam or OA
journal?" (`analyze`) → skip if SKIP → notify — failed one run in six with "This operation was
aborted": one two-minute wall-clock limit over the whole answer, no second attempt, and nowhere for a
failure to go, so "notify me unless it is spam" became "tell me nothing" whenever the model was down.

## Decision

### A chat turn

**A broken model stream fails the turn and says so in the transcript.** There is no retry, no
`ProviderError.retryable` and no `retrying` wire event. What is durable about the turn is untouched
([0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)): a turn interrupted by a dead _worker_ is still resumed from its last round.

If `TypeError: terminated` / `SocketError: other side closed` or `500 upstream command exited
prematurely` reappears in the server log, **re-measure the fault** — its period, its length, how late
a streaming client learns of it — before adding a retry. The removed one was fitted to one machine's
cron: three attempts per round and four per turn because a fourth would not outlast a restart, and a
3 s then 25 s backoff because 10 + 3 + 25 clears a 31-second outage. Those are not general numbers,
and a `retrying` event is a permanent obligation on every client of the wire. Retry is cheap to add
back and expensive to leave lying around half-justified.

### A workflow `analyze` or `agent` step

**Three limits instead of one** (`modelStepLimits`, `server/src/workflows/model-step.ts`):

- `firstOutputMs` = 5 min — the model must say _something_, reasoning included. This is loading.
- `stallMs` = 2 min — once started, it may not go quiet for longer.
- `attemptMs` = 15 min — one attempt ends here however steadily it streams.

Each raises a `ModelTimeout` naming the limit ("The model did not start answering within 5
minutes."), never a bare `AbortError`.

**Up to two retries, 10 s then 30 s apart** (`retryDelaysMs`). `worthRetrying` asks again for
timeouts, connection failures, 408, 429 and every 5xx, and for an `analyze` answer that did not fit
its schema; not for any other 4xx, which fails identically three times. **An `agent` step with write
authority is retried only if it has called nothing yet** — a retry after a write would make it twice.
A late success says `(try 2)`; a final failure says `Tried 3 times. The last time: …`.

**A `failed` output port** (`failedPort`, `container-model/src/workflow-ports.ts`). When the step
fails for good it fires `failed` with the error text and nothing else on the step fires. Wired, the
run carries on down that path and can finish `done`; unwired, the run ends as before. The value is
recorded either way.

## Consequences

- On a gateway that is not cutting streams, a chat turn costs nothing for having no retry. On one that
  is, a turn loses its work and says so, and the person watching can go and look.
- **Longer step limits have a price.** A workflow holds a worker while it waits (`WORKER_CONCURRENCY`,
  4 by default), and the pool is the chat's too. Three attempts at five minutes is a quarter of an
  hour per run; a burst of mail during an outage can hold every worker. The limits are a field on the
  runner so raising them is one line.
- **Only model steps get `failed`.** Every other step failing is a bug or a configuration problem,
  worth stopping the run for. A model failing is weather.
- **An unfired optional input still skips its step.** "A wired port with nothing on it skips the step"
  is the runner's whole control flow ([0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md)), so the workflow skill says to wire `failed`
  into `after` only, or into a notify of its own. A port takes the first wire whose source ran.
- A run that took the failure path reports `done`; the failed step is red on the canvas and its error
  is in the run history.
- `continueOnError` is untouched and still has no UI.

## History

- 2026-09-10 — A broken chat round was asked for again: retryable `ProviderError`, 3 attempts per
  round and 4 per turn, 3 s and 25 s backoff, a `retrying` wire event.
- 2026-09-10 — The gateway's restart cron was fixed and the retry removed whole (was ADR 0150).
- 2026-09-15 — Workflow model steps got three limits, two retries and a `failed` port (was ADR 0166).
