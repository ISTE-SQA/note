# ADR 0095 — A turn says things before it answers, and they belong where it said them

- **Status:** superseded by [0074](0074-a-turn-is-drawn-as-it-happened-and-can-be-steered.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-29
- **Extends:** [ADR 0091](0091-an-approval-belongs-where-the-decision-was-made.md) — the rail is where
  a turn is drawn, and [ADR 0049](0049-a-turn-is-a-job-with-a-durable-spine.md) — a turn parks rather than blocks

## Context

A turn is rounds (ADR 0092): the model thinks, says something, asks for a tool, reads the result, and
goes round again until it answers. Three of those four have a place on the rail. The third does not,
and reasoning tokens are the only thing the stream separates from the answer — a round's **text**
arrives on the same channel as the reply and was appended to it.

So a six-round turn produced this, reported on 2026-08-29 with a screenshot:

> the "answers" the agent does in between are all rendered at the end, which looks completely wrong

Six sentences of narration — "Found the Samples directory. Now let me look up the steps I need." —
collected at the bottom of the transcript, under the rail they were describing step by step, in the
place where the reply goes, in the present tense of work that had finished minutes earlier. The
transcript is a timeline and this was the one thing in it that had been sorted out of time.

Two more reports came from the same screen, and they are the same subject: what a turn looks like
while it is happening.

> also the stop button does absolutely nothing when e.g. a approve request is there

> also the first thought block only appears after it is done — and the thought thing should be named
> thinking while it is happening, and have a spinner as icon

Measured on the second stack against `qwen-38-27B`: the rail said **"Working…" for 29 seconds** and
then replaced it with a finished "Thought · 39s". That is the model's time to its first token — the
system prompt is long and the skills are read into it — and the one row on screen during the longest
part of a turn described none of it, then vanished. Stop, meanwhile, was guarded on having a live
turn, which is precisely what a parked one does not have: the client sent nothing at all.

## Options

**Leave the text in the answer and mark it up.** Rejected. Whatever the marker, the sentences are
still in the wrong place: the interesting thing about "Found the Samples directory" is that it was
said _before the search that followed it_, and no amount of styling at the bottom of the message
restores that.

**A step kind for it.** Chosen. `chat_node.steps` is already the record of what happened in a turn,
already a discriminated union, and already rendered as the rail. A round whose text is followed by
tool calls is a round that had not finished answering, so its text is a `said` row at the point it
was said; the last round's text is the answer, and it is the only text the message keeps as its
content. The server decides this — it is the half that knows whether calls followed — and the client
mirrors it for the live turn, flushing the buffer at the same moment it flushes the thinking one.

**Show the round's text only when the turn settles.** Rejected. It streams, and text appearing token
by token is how a person knows the model is answering rather than stuck. It is drawn as the answer
while it arrives and becomes a row the moment a call proves it was not one — one small jump per round,
in exchange for a transcript that is in order.

**Keep "Working…" and add a spinner to the thinking row.** Rejected as half the fix. The row that
says "Working…" is _replaced_ by the thinking row, so the longest wait in a turn is spent looking at
a row that is about to be thrown away. The thinking row starts empty instead — same icon, same
position, same word — and fills in. Nothing is swapped for anything, and a round that is still
thinking says "Thinking" with a spinner whether or not a token has arrived yet.

**Make Stop work while parked.** No option, really: the server already settles a parked turn as
`aborted` and withdraws the question. The guard on the client was the whole bug. "Answer now" goes
the other way and is hidden while a turn is parked — a turn waiting on a question is not going to
answer now or at any other time until the question is answered, and a third button under two that do
answer it reads as a third option.

## Decision

1. **`{ kind: "said", text }`** joins the step union. The server pushes one when a round ends in tool
   calls and something was said; `state.answer` takes only the text of the round that ends the turn.
2. The client's live turn keeps the round's text in the same buffer as before and flushes it into a
   `said` row on the first tool event of the next batch — **appended**, with the round's thinking, in
   the order they happened. (They were prepended, which put the second round's reasoning above the
   first round's search until the next stored node put it back.)
3. `said` rows render as rendered markdown, small and muted, expanded — it is the one kind of text on
   the rail that was written to be read, so it is not behind a chevron.
4. A round that has produced nothing yet is a **thinking row**, empty, spinning, saying "Thinking".
   It is not shown when something else on the rail already says so: a thinking block that is
   streaming, a call that is running, a question waiting, or the answer arriving.
5. **Stop is guarded on the turn, not on the stream.** A parked turn is stopped like any other.

## Consequences

- A turn reads in the order it happened, and the answer under it is the answer.
- `said` is a new member of a stored union, so a transcript written today does not parse in a client
  from before it. That is the same one-way step every kind in this union has been; there is no
  migration, and an older step (`settled`, ADR 0074) is still filtered out rather than removed.
- The step is the model's own text and is not a claim the platform is making. It is drawn as markdown
  by the same renderer, with the same embed handling, so a container it names mid-turn is a chip.
- A turn's narration is no longer part of the message's **content**, so it is not in the chat's text
  projection and not in the index (`containers/text.ts` reads `chat_message.content`). That is the
  right side of the trade: "Now let me look up the steps I need" is not what anybody is searching a
  conversation for, and the answer, the prompt and the containers the turn made are all still there.
  It is also out of the history a later turn is given, which is the same sentence for the same reason.
- Nothing about parking changed. A stopped parked turn keeps what it had, as an `aborted` node, and
  the question it stopped on is withdrawn — which was already true and is now reachable.
