# ADR 0166 — A model step waits for loading, asks again, and can fail somewhere

- Status: superseded by [0149](0149-a-chat-turn-does-not-retry-a-model-step-does.md), which absorbed it on 2026-09-26
- Date: 2026-09-15
- Relates to: ADR 0037 (workflows), ADR 0055 (the agent step), ADR 0149/0150 (the chat's retry, and
  its removal)

## Context

A production workflow — _mail received → read it → "Spam or OA journal?" (analyze) → skip if SKIP →
notify_ — failed one run in six with **"This operation was aborted"**, and that mail produced no
notification.

The cause was the `analyze` step's one limit: `setTimeout(() => controller.abort(), 120_000)` over the
whole answer. An abort with no reason rejects with Node's generic sentence, the node caught it as
"failed", and the run ended there. Three things were wrong with that, and the reporter named all three:

1. **Two minutes, wall clock, is the wrong shape.** A deployment that is _loading_ says nothing for
   minutes and then answers quickly; one that is _thinking_ streams reasoning for longer than two
   minutes while making steady progress. One wall-clock limit cuts off the first and must be absurd to
   spare the second. The agent step had the same flaw at three minutes.
2. **Nothing asked again.** A busy gateway a few seconds later is usually not busy.
3. **A failure had nowhere to go.** `continueOnError` existed in the runner but nothing set it, and it
   would not have helped: a failed node produces no outputs, so everything downstream is skipped.
   "Notify me unless it is spam" became "tell me nothing" whenever the model was down.

## Decision

**Three limits instead of one** (`workflows/model-step.ts`, `modelStepLimits`):

- `firstOutputMs` = 5 min: the model has to say _something_ — reasoning counts — within this. Loading.
- `stallMs` = 2 min: once it has started, it may not go quiet for longer.
- `attemptMs` = 15 min: one attempt ends here however steadily it streams.

Each raises a `ModelTimeout` whose message names the limit ("The model did not start answering within
5 minutes."), never a bare `AbortError`.

**Up to two retries** for `analyze` and `agent`, 10 s then 30 s apart. Asked again: timeouts,
connection failures, 408, 429, 5xx, and an `analyze` answer that did not fit the schema. Not asked
again: any other 4xx — an unknown model or a bad key fails identically three times. An `agent` step
with write authority is retried **only if it has called nothing yet**, because a retry after a write
would make the write twice. The summary says `(try 2)` on a late success and the error says
`Tried 3 times. The last time: …` on a final failure.

**A `failed` output port** on `analyze` and `agent` (`failedPort` in `workflow-ports.ts`). When the
step fails for good it fires `failed` with the error text, and nothing else on the step fires. If
anything is wired to it the run carries on down that path and can finish `done`; if not, the run ends
as before. The value is always recorded, so the history carries the sentence either way.

## Why not…

**…reinstate ADR 0149.** That retried a _round_ inside a chat turn, streamed a `retrying` event to
every client, and had its backoff fitted to one gateway's five-minute restart cron; ADR 0150 removed
it when the cron was fixed. This retries a whole unattended step, has no wire event, and exists for
failures that are ordinary rather than one measured fault: a cold model, a busy backend.

**…longer limits.** A workflow holds a worker while it waits (`WORKER_CONCURRENCY`, 4 by default), and
that pool is the chat's too. A gateway that accepts connections and never answers costs
`firstOutputMs` per attempt, per run: three attempts at five minutes is a quarter of an hour for one
mail, and a burst of mail during an outage can hold every worker. The numbers are a field on the
runner so that raising them is one line, and this paragraph is the cost of doing so.

**…a `failed` port on every step.** Every other step failing is a bug or a configuration problem,
worth stopping the run for. A model failing is weather.

**…treat an unfired optional input as empty.** It would let `failed` feed a notification's body on the
same step the success path reaches. But "a wired port with nothing on it skips the step" is the whole
of the runner's control flow (ADR 0037) — a branch's arms rely on it — so the rule stays, and the
workflow skill says to wire `failed` into `after` only, or into a notify step of its own.

## Consequences

- To keep the production workflow's notification when the model is down, add one wire: _Spam or OA
  journal?_ `Failed` → _Notify_ `After`. It already has _Skip if SKIP_ `No` there; a port takes the
  first wire whose source ran.
- A run that took the failure path reports `done`. The failed step is red on the canvas and its error
  is in the run history.
- `continueOnError` is untouched and still has no UI.
