# 0150 — The gateway was fixed, so the retry goes

- **Status:** superseded by [0149](0149-a-chat-turn-does-not-retry-a-model-step-does.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-10
- **Supersedes:** [ADR 0149](0149-a-broken-round-is-asked-for-again.md), on the same day

## Context

ADR 0149 taught the turn loop to ask for a round again when the model stream broke. It was written
against one specific, measured fault: the LiteLLM proxy at `llm.example.org:4000` was
being restarted every five minutes, at four seconds past, for twenty-odd seconds each time — about 7%
of the clock. Any request in flight at `:x2:04` or `:x7:04` died, which meant an agent turn of four
minutes failed roughly four times in five.

Every number in that ADR came from that fault. Three attempts, because a fourth would not have helped
against a proxy that was down. A backoff of three seconds and then twenty-five, because the outage ran
21–31 seconds and a streaming client did not learn of it for the first ten. Four retries per turn,
because two restarts is as much as a chat turn should try to survive. The mechanism was not a general
policy; it was a shape cut to fit one machine's cron.

**That cron is gone.** Verified before removing anything:

| probe                                            | result                                                                 |
| ------------------------------------------------ | ---------------------------------------------------------------------- |
| 1339 TCP connects over 16 minutes, three targets | **0 failures**, across four `:x2:04`/`:x7:04` boundaries               |
| LiteLLM connect latency                          | 12 ms min, 15 ms median, 64 ms max                                     |
| Ollama's one-second stall at `:04`               | **gone** — it was the tell that a periodic job touched the whole stack |
| a 238-second streaming agent turn                | completed, wrote its workflow, **no retry fired**                      |

The Ollama detail is what makes this a fix rather than a quiet interval. Its stall was collateral from
whatever ran at `:04`; a proxy merely made more robust would not have taken that with it.

## Decision

**Remove the retry, whole.** `ProviderError.retryable`, the status classification, the split of
`stream()` into `open()` and `read()`, the attempt loop and its three constants, the `backoff` test
seam, and the `retrying` wire event all go, along with their tests. `agent/litellm.ts` and
`agent/runtime.ts` return to what they were.

The argument for keeping it is real and was weighed: a bounded retry on a transient transport failure
is defensible against any gateway, and without it the next hiccup anywhere costs a whole turn's tool
calls again. It loses to two things. The numbers are calibrated to a fault that no longer exists —
25 seconds is not a general backoff, it is the length of one restart — so what would remain is a
mechanism nobody could tune without re-deriving where it came from. And the `retrying` event is a
permanent obligation on every client of the wire protocol, carried for a fault measured once.

Retry is the sort of thing that is cheap to add back and expensive to leave lying around
half-justified. ADR 0149 keeps the measurements; if a gateway starts cutting streams again, that is
where the shape and the reasoning are, and re-deriving the constants against the _new_ fault is the
work either way.

## Consequences

A broken stream fails its turn again, and says so in the transcript. On this gateway, as it now
stands, that costs nothing: nothing is cutting streams.

What is worth watching is the reappearance of `TypeError: terminated` / `SocketError: other side
closed` or `500 upstream command exited prematurely` in the server log. One of those means the fault
is back, and the response is to re-measure the outage — its period, its length, and how late a
streaming client learns of it — not to reinstate ADR 0149's constants on the assumption that the new
fault has the old one's shape.
