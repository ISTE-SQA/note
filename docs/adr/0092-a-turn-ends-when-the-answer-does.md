# ADR 0092 — A turn ends when the answer does

- **Status:** superseded by [0074](0074-a-turn-is-drawn-as-it-happened-and-can-be-steered.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-29
- **Supersedes:** [ADR 0074](0074-a-settled-turn-says-what-it-did.md) — a settled turn no longer says
  what it did

## Context

ADR 0074 gave every turn that changed something a closing row: one model-written sentence in the past
tense, a "Left undone: …" line where there was any, and a chip per container the turn touched. The
sentence and the line were a second provider call, constrained to a two-field JSON schema; the chips
were the platform's own record and could not be wrong.

In use it reads as an epilogue nobody asked for. The answer above it has already said what was done —
the system prompt requires it: "when you create or change something, say plainly what you did and
where it is" — so the sentence is the same claim in different words, arriving a beat later, under a
rule, in a slightly different voice because it was written by a call that could not see the
conversation. `left` compounds it: a model asked what it did not finish will find something, and the
line reads as a to-do list the turn has handed back.

Reported on 2026-08-29 as "that weird summary text below the last message, and these 'what to do next'
things".

## Options

**Keep the chips, drop the prose.** The chips are facts and they are clickable, and dropping only the
two model-written fields would also drop the extra call. Rejected on the report: what is unwanted is
the block, not one line of it. A row of chips under an answer that already names the same containers
as embeds — which the prompt also asks for, as `!embed[…]{mode=link}` — is the same duplication one
size smaller.

**Drop the block.** Chosen. The turn ends with the answer. What was touched is in the answer, as
chips the model wrote where they belong in a sentence; what actually happened is on the rail above it,
step by step, with the tool output behind each row.

**Remove the `settled` step from the protocol.** Rejected for now. `chat_node.steps` is a stored
discriminated union, and a union that has lost a member does not parse the rows written while it had
one — the transcript would fail to load rather than skip a row. The kind stays, documented as legacy,
and `ChatMessage` filters it out. Removing it is a migration over every stored turn, and that is the
day it can go.

## Decision

1. `AgentRuntime.settlement`, `settlementSchema`, `touchedIn`, `titles` and the `ask` helper they
   shared are removed. `advance` returns what `converse` returned.
2. Nothing writes a `settled` step. `chatStepSchema` keeps the kind, marked legacy.
3. `ChatMessage.vue` draws no settlement and goes on filtering `settled` out of the rail, so an old
   turn's stored row is skipped rather than drawn as a tool call that never happened.

## Consequences

- One fewer provider call per turn that changed anything — the cheapest call the system made, and now
  not made at all.
- `LlmRequest.responseFormat` is back to one caller, the workflow runner's `analyze` node. It stays;
  it is the workflow's, and ADR 0037 is what it is for.
- The durability tests that counted conversation rounds by filtering on `responseFormat` no longer
  need to: every provider call in a chat turn is a round again.
- **Not addressed:** whether an answer reliably says what it changed. It is asked for in the prompt
  and nothing enforces it. The settlement did not enforce it either — it restated it — so this is not
  a capability being given up.
