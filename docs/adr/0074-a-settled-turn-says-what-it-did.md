# ADR 0074 — A settled turn says what it did

- **Status:** superseded by [ADR 0092](0092-a-turn-ends-when-the-answer-does.md)
- **Date:** 2026-08-26
- **Closes:** `PLAN.md` M10 item 8's last sentence — "the chat's own use of it (a settled turn that
  names what it touched) is still open" — and [ADR 0037](0037-a-workflow-is-a-graph-over-the-same-operations.md)
  item 4's promise that structured output "gives the chat something it wants"
- **Follows:** [ADR 0035](0035-what-the-agent-may-do.md) — `own` is where "what this turn made" already
  lived
- **Follows:** [ADR 0049](0049-a-turn-is-a-job-with-a-durable-spine.md) — a settlement is written at the same
  boundary as everything else durable about a turn

## Context

`LlmRequest.responseFormat` has existed since ADR 0037: a JSON Schema the answer is constrained to,
sent to LiteLLM as `response_format: { type: "json_schema", strict: true }`, honoured by the mock
provider as well. Its only caller was the workflow runner's `analyze` node. The chat — the thing that
runs a hundred times a day — had never used it.

And a turn that did something ended by saying nothing about it. The answer might mention a folder it
made; it might not; a turn that ran eight tools ended with a paragraph and a timeline of collapsed
rows, and "what actually changed in my tree" was a question you answered by looking.

## Options

### Who says what was touched

**The model.** Rejected outright, and it is the tempting shape because it is one call for everything.
A model asked to list the containers it touched will produce ids that look right — including ones from
earlier in the conversation, and ones it invented. A settlement that names a container the turn never
involved is worse than no settlement, because it is the sort of wrong that reads as authoritative.

**The record.** Chosen. Two sources, both facts this process already holds: `state.created` — ADR
0035's `own`, the containers this turn made — and the tool steps, each of which carries the id its
call was aimed at. A call that failed or is still waiting is left out.

How each one was touched is read off the operation's **name**, which is the one heuristic here and is
safe because the vocabulary is ours: everything that reads is `read_*`, `list_*`, `search_*` or
`*_upstream`, and everything else that names a container changes it. An operation that broke that rule
would show as "changed", which is the cautious side of the mistake.

So the model's part is the two things only it can write: the sentence, and what it started and did not
finish.

### Free text, or a schema

The sentence could have been an ordinary completion. Asked in prose for one sentence, a model answers
with three and an apology, and the caller ends up trimming prose — which is the thing structured
output exists to stop. Under a schema the answer _is_ a value: `{ summary, left }`, both required,
`additionalProperties: false`, which is what `strict: true` means to LiteLLM. `left` is empty far more
often than not, and that is the point of asking for it as a field rather than hoping to find it in a
paragraph.

### When it runs

**Only for a turn that changed something.** A question answered has nothing to settle, and a model
call per turn to say "answered a question" is a tax on every conversation in the product. What decides
it is the record, not the model: if nothing was created or changed, there is no settlement and no
call.

**And a failure is not a failed turn.** The work is done and stored by the time this runs; a
settlement that could not be written is one row missing from a timeline. It is logged and swallowed —
and the ids are still recorded, because those cost nothing and are the half that cannot be wrong.

### Where it is stored

**A step, not a field on the node.** `chat_node`'s steps are JSON and already a discriminated union,
so a third kind needs no migration, and the settlement genuinely is the last row of the turn's
timeline. The client draws it under the answer rather than above it: it is what the turn _did_, and it
belongs after what it said.

## Decision

1. `chatStepSchema` gains `kind: "settled"` with `summary`, `left` and `touched[]` — each entry a
   container id, its title and one of `created` / `changed` / `read`.
2. `touchedIn(state)` in `runtime.ts` derives `touched` from `state.created` and the tool steps.
   Exported, and unit-tested without a database.
3. `AgentRuntime.settlement` runs after a turn settles `done`, only when something was created or
   changed, and makes one provider call with `responseFormat` and no tools.
4. Titles are read through `containers.get` **as the user**, so a container they may no longer read is
   dropped from the row rather than named in it.
5. The chat plugin draws the settlement under the answer: the sentence, "Left undone: …" where there
   is any, and a chip per container that opens it.

## Consequences

- A turn that changed the tree ends with a line saying so, and every chip in it can be clicked.
- One extra model call per turn that changed something, with no tools and a two-field schema — the
  cheapest call this system makes, and it is not made at all for a conversation that only talks.
- The mock provider fills a schema, so the end-to-end suite gets a settlement without a model.
- `provider.seen` in the durability tests now holds conversation rounds _and_ settlements; the test
  that counts rounds filters on `responseFormat`, which is the thing that tells them apart.
- **Not built:** using the settlement anywhere but the transcript. It would make a good chat title,
  and `chats.ts` says out loud that a title should not cost a model call — that decision stands until
  somebody changes it there.
