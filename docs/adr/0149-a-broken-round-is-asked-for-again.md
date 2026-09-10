# 0149 — A broken round is asked for again

- **Status:** superseded by [ADR 0150](0150-the-gateway-was-fixed-so-the-retry-goes.md) (2026-09-10)
- **Date:** 2026-09-10
- **Follows:** [ADR 0049](0049-a-turn-is-a-job-with-a-durable-spine.md), [ADR 0095](0095-a-turn-says-things-before-it-answers.md)

## Context

The gateway this instance talks to closes the HTTP response in the middle of a generation. It is not
a Note bug and there is nothing on this side of the wire to fix: a bare `curl`, with no server in the
path, gets the same treatment.

```
exit=18 after 265s
curl: (18) transfer closed with outstanding read data remaining
…{"delta":{"reasoning_content":" old"}}
```

Two shapes, measured on 2026-09-10 against the institute's DGX proxy. `qwen-38-27B` closes the socket
mid-`reasoning_content` — undici reports `TypeError: terminated` with a `SocketError: other side
closed` cause. `qwen-35-122B` gets as far as an error document: `500 upstream command exited
prematurely. Received Model Group=qwen-35-122B`, which is the one that names the cause — the vLLM
process behind the model group exits during generation. `ollama_chat/gpt-oss:20b`, which is not a
vLLM deployment, completed the same prompt every time.

What made this expensive was not the failure but what the turn did about it. The stream is consumed
in one `try` in `agent/runtime.ts`, and anything it threw ended the turn: a user's turn on 2026-09-10
lost eight completed tool calls and a hundred and twelve seconds of thinking to one FIN, and the
transcript said `fetch failed`. The tool results were still in `state.messages` at that moment,
un-lost — the loop simply had no way to say "ask that again".

A retry is also not free to add, because the round is **streamed**. By the time the connection breaks,
a person has been shown half a reasoning block, token by token (ADR 0095). Asking again re-says it
from the beginning, and a client that is not told renders both copies.

## Decision

**The round is asked for again, up to a bound, and the client is told to drop what it was shown.**

Three parts:

1. **The provider says which failures are worth asking about.** `ProviderError` carries `retryable`.
   The LiteLLM client sets it for a connection that failed or broke, and for the statuses that are the
   gateway talking about itself — 408, 425, 429, 500, 502, 503, 504. A 400 for a bad tool schema or a
   401 for a dead key is not retryable, because the same request earns the same answer. An abort is
   returned unchanged: stopping a turn aborts the fetch on purpose, and a cancelled round must never
   be asked for again.
2. **The round is the unit, and it is bounded twice.** Three attempts at any one round, and four
   retries across all the rounds of one uninterrupted stretch of work. The second bound is the one
   that matters: without it the real bound is `streamAttempts × maxRounds`, which is 48 requests at a
   gateway failing every one of them. Neither is persisted — a turn resumed an hour after a park
   (ADR 0049) meets a different gateway and starts with a full budget.
3. **A `retrying` event, carrying no node.** Every finished round is already closed into steps on the
   client; the only thing wrong there is the fragment in flight, so the event says "drop that
   fragment" rather than re-sending the whole transcript.

**The backoff is measured, not guessed: 3s, then 25s.** The gateway was polled once a second through
one of these failures. It stopped accepting connections at 17:52:04 and answered again at 17:52:35 —
**31 seconds down, the whole proxy, not just the model group** — and the client streaming through it
did not report the cut until 17:52:14, so ten seconds had already gone by the time this side could
know. The first retry is quick, for a route that fails over onto a healthy replica; the second is long
enough that 10 + 3 + 25 clears a 31-second restart with room to spare.

The first version of this used 1s and 3s, and it is worth recording why that was wrong: it retried
twice into a proxy that was still down both times, which is the same as not retrying while looking as
though it does something. The numbers were only right once something measured them.

## Consequences

Verified against the live gateway. A turn that would have died at round 5 with `fetch failed` instead
spent two attempts, waited, landed the third on a recovered proxy, wrote its workflow and answered —
247 seconds end to end, of which about 28 were the retry, and nothing in the transcript says it
happened.

**What this does not fix is a gateway that is down.** Three attempts over 28 seconds is deliberately
too short to ride out an outage measured in minutes, because a turn that spends twenty minutes
discovering that a proxy is dead is worse than one that says so quickly: the person watching can then
go and look. `docs/agent/operations.md` is unaffected — no operation gained or lost a risk class, and
nothing runs twice: this is one broken HTTP response being asked for a second time.
