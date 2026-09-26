# 0074 — A turn is drawn in the order it happened, ends with its answer, and can be steered while it runs

- **Status:** accepted
- **Date:** 2026-08-26
- **Revised:** 2026-09-15
- **Absorbs:** 0092, 0095, 0097, 0160
- **Related:** [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md), [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md), [0149](0149-a-chat-turn-does-not-retry-a-model-step-does.md), [0001](0001-a-document-is-markdown-source-in-one-dialect.md)

## Context

A turn is rounds ([0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)): the model thinks, says something, asks for a tool, reads the
result, and goes round again until it answers. The transcript draws a turn as a **rail** of steps
above its answer. Every rule here comes from a report of the rail lying about the order or the state
of a turn:

- the text of every intermediate round was appended to the answer, so six sentences of narration
  ("Found the Samples directory. Now let me look up the steps I need.") collected at the bottom, in
  the place the reply goes;
- the rail said "Working…" for 29 seconds of time-to-first-token and then swapped it for a finished
  "Thought · 39s";
- a streamed `!embed[019ff…]` was drawn as a full-width embed until `{mode=link}` arrived, because
  the renderer mounted the first reading and never looked again;
- the composer was shut for the length of a turn, so correcting one going the wrong way meant Stop,
  which throws away every round that was right;
- Stop did nothing while a turn was parked on a question;
- a turn that changed things closed with a model-written epilogue restating the answer.

## Decision

### 1. The rail is the record of what happened, in order

`chat@1` stores a node's steps as a discriminated union (`chatStepSchema`,
`packages/protocol/src/agent.ts`). Its kinds are `thinking`, `said`, `steer` and `tool`.

- **`said` is narration.** A round whose text is followed by tool calls had not finished answering,
  so its text is a `said` step at the point it was said. The server decides this — it is the half
  that knows whether calls followed — and pushes the step; the client mirrors it for the live turn,
  flushing the buffer into a `said` row on the first tool event of the next batch, **appended** with
  the round's thinking in the order they happened. It is drawn as rendered markdown, small, muted and
  expanded (`SaidStep.vue`), with the same embed handling as the answer.
- **Only the final round's text is the message's `content`.** Narration is therefore not in the
  chat's text projection, not in the index, and not in the history a later turn is given. The
  answer, the prompt and what the turn made are.
- **A round that has produced nothing yet is a thinking row**, empty, spinning, saying "Thinking" —
  the same row that then fills in, so nothing is swapped. It is not shown when something else on the
  rail already says so: a streaming thinking block, a running call, a waiting question, or the answer
  arriving.
- **A call has a row as soon as its name is known.** The provider emits `toolStart` when a streamed
  call's name first arrives; the runtime emits a `running` tool step, and `callTool` fills the same
  row under the same `callId`. An approval is never the first sign of a call.

**A row is dropped; the message is not.** `chatStepsSchema` is a codec that parses each step on its
own and drops a kind it does not know, and `chat-document.ts` reads steps the same way. A step kind
added later therefore costs an older reader one row, not the conversation. It is a `z.codec`, not a
`.transform()`, because `fastify-type-provider-zod` _encodes_ replies through the response schema and
a transform cannot run backwards (`ZodEncodeError`, answered as a 500 on `GET /api/chats/:id`).

### 2. A turn ends when the answer does

There is no closing row, no settlement and no second provider call. What was touched is in the
answer — the system prompt requires it to say plainly what was done and where, as
`!embed[…]{mode=link}` chips — and on the rail, step by step, with the tool output behind each row.

`LlmRequest.responseFormat` has one caller, the workflow runner's `analyze` step ([0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md)).

### 3. An answer is rendered while it is half-written

**Rendered markdown draws what the source says now, not what it said when first mounted.** An embed
is redrawn when its container or mode changes, into a **fresh element** keyed `containerId:mode`
(`EmbedHost`): the shell attaches a shadow root to the element it is given and a shadow root cannot
be removed, so a second mount into the same element is invisible. The mount is generation-counted,
because drawing is asynchronous and two can be in flight.

**A source that is still being written holds back its unfinished tail.** The renderer cannot know a
string is growing, so the caller that knows says so: the chat cuts a trailing embed off the answer
while the turn streams (`asFarAsItIsWritten`, `plugins/chat/src/lib/streaming-markdown.ts`). The trim
is what a reader sees; the redraw is the invariant.

The rule for the next streaming surface: **a construct at the end of a growing string has no meaning
yet.**

**The mock provider streams a long word in 12-character pieces** and names containers the way
`prompt.ts` asks a model to. Without both, nothing below the browser produces `!embed[019ff…]` as an
intermediate state, and the e2e suite would not exercise the incremental renderer.

### 4. A running turn can be steered

- **A message sent while a turn runs is an `agentSteer` frame.** `AgentTurns.steer` appends it to
  `chat_turn.steering` (jsonb, migration `0001_chat_turn_steering.sql`) — a column, like `cancelled`
  and `finalizing`, because the frame may reach an instance that is not carrying the turn.
- **It is read at a round boundary**, under a row lock. Each message goes to the model as a user
  message and is recorded as a `steer` step. A round that was about to be the answer becomes
  narration instead and the loop runs another round. A finishing round does not read the queue.
  Later turns see steering folded into the prompt it followed.
- **Nothing written is lost.** What is still queued when the turn settles — done, error or stopped —
  comes back in the delete's `RETURNING` and starts the next turn, whose prompt node carries the first
  message's id. A steer that finds no running turn starts one, so "stop, do this instead" works.
- The composer shows Send next to Stop while a turn runs, and a queued message shows under the
  conversation until the agent reads it.

### 5. Controls follow the turn, not the stream

- **Stop is guarded on the turn.** A parked turn is stopped like any other: the server settles it
  `aborted`, keeps what it had and withdraws the question.
- **"Answer now" is hidden while a turn is parked.** A turn waiting on a question will not answer
  until the question is answered, and a third button beside the two that answer it reads as a third
  option.
- **A reopened chat reads its transcript again.** Sessions are cached for the life of the page; `load`
  re-reads and merges, a frame for an unknown node triggers a re-read before the turn is revived, and
  `shell.reconnected` re-reads every open session, because the socket has no replay.
- **The prompt's page is not blanked by settling.** `importMessageTables` writes the body cache only
  after a real conversion — a just-subscribed document can read as empty, and `??` does not fall back
  from `""` — and the bubble falls back from an empty body to the message's own text. This fix is
  reasoned, not reproduced.

## Consequences

- A turn reads in the order it happened, and the answer under it is the answer.
- A new step kind is a one-way change for readers that predate it, and costs them a row. An older
  server rejects `agentSteer` as an unknown frame, which the shell reports as an error.
- A reference the agent writes appears a token after its id does, and never as a card first.
- **Not addressed:** whether an answer reliably says what it changed. The prompt asks; nothing
  enforces it.

## History

- 2026-08-26 — A turn that changed something closed with a `settled` step: a model-written summary
  under `responseFormat`, a "Left undone" line and a chip per touched container.
- 2026-08-29 — The settlement removed; a turn ends with its answer; `settled` kept as a legacy kind
  and filtered (was ADR 0092).
- 2026-08-29 — Narration became `said` steps; the thinking row replaced "Working…"; Stop works on a
  parked turn; "Answer now" hidden while parked (was ADR 0095).
- 2026-08-29 — Embeds redrawn on change into a fresh element; a streaming answer holds back its
  trailing embed (was ADR 0097).
- 2026-09-05 (undated in the records) — `settled` removed from the step union with no migration,
  because steps are parsed one by one and an unknown kind is dropped.
- 2026-09-15 — Steering a running turn; transcripts re-read on reopen; `toolStart` rows (was ADR 0160).
