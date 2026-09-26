# ADR 0094 — A yes to a container is a yes to what goes in it

- **Status:** superseded by [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-29
- **Amends:** [ADR 0035](0035-what-the-agent-may-do.md) — the four classes stand; `own` becomes a
  fact about the **conversation** rather than about the turn, and it now answers whether a `write`
  asks rather than only which class it is in
- **Follows:** [ADR 0049](0049-a-turn-is-a-job-with-a-durable-spine.md) — the turn is the thing that is durable, and
  that is exactly why the consent could not live on it
- **Follows:** [ADR 0091](0091-an-approval-belongs-where-the-decision-was-made.md) — the question is
  a row in the transcript, which is also where the sentence about how far a yes reaches has to go

## Context

Ask mode was unusable for anything with more than one step, and the report said so in one sentence:
"when I gave the agent the permission to create a certain container, I do not want to need to provide
permission again to then add stuff to that container."

The trace of "make me a folder for the trip and put the itinerary in it" was four questions:

1. Create a folder called “Trip”. — _yes_
2. Create a document called “Itinerary” in “Trip”. — _yes_
3. Change “Itinerary”. — _yes_
4. Create a document called “Packing list” in “Trip”. — _yes_

Every one of those is the same decision. The person agreed to a folder existing and to it being
filled; being asked four times is not four decisions, it is one decision chopped into pieces small
enough that nobody reads them by the third. That is the failure mode approval fatigue is named after,
and it is worse than not asking: it trains somebody to click yes without looking, which is the state
in which the one question that mattered goes past.

ADR 0035 already had the right concept and scoped it too narrowly. `own` — "what the agent created in
this conversation" — was what made tidying its own output ordinary while rearranging somebody else's
tree escalated. Two things stopped it from answering this:

- **It was per turn, not per conversation.** It lived in a column on the turn row, and the turn row
  is deleted when the turn settles (ADR 0049). So "the folder you just approved" was a fact the very
  next message no longer had. The doc comment beside it said "in this conversation" throughout; the
  code had always meant "in this turn", and nobody noticed because the only thing reading it was an
  escalation that rarely fired twice.
- **It only chose a class.** `own` could turn a `confirm` into a `write`. In ask mode a `write` asks
  anyway, so in the one mode where the questions come from, it changed nothing at all.

## Decision

**A `write` whose every container argument is something the assistant made in this conversation does
not ask.**

Three parts, and each is load-bearing.

**The set is durable and per chat.** `agent_owned_container` is a row per `(chat, container)`,
written when a call that makes a container runs. It is a **consent record**, not a provenance one: in
ask mode nothing gets into it without a yes, because the call that would have made it is a `write`
and a `write` asks. Both foreign keys cascade, so a deleted conversation takes its consents with it.

**Every container argument, and absent counts as outside.** `containerArgsOf` is the same derivation
a confined workflow step uses (ADR 0055), against the same closed list of argument names that types a
container port on the canvas. `move_container` names two containers, so moving something the
assistant made into a folder it did not still asks. An argument that is missing is not skipped — the
hole that leaves is shaped exactly like the calls that leave it out.

**What it makes joins the set.** A folder approved once covers the pages put in it, and the pages put
in those. The reach is a subtree of things whose existence was consented to, bounded by the yes at
its root — not "this conversation may now write anywhere".

**`confirm` is untouched, by anything.** Not by a sticky grant, not by this. Delete is `confirm`, so
the assistant still asks before trashing the folder it made ten seconds ago, and that asymmetry is
the point: agreeing that a thing should exist says nothing about agreeing that it should stop
existing.

**And the question says so.** A request carries `grantsContents`, true for the calls that make a
container, and the approval row in the transcript says "Yes also covers what the assistant puts
inside it, in this conversation." A consent that widens is fine. A consent that widens silently is
not — and this is the only surface where the sentence can be read at the moment it applies.

## Consequences

- Ask mode becomes a mode somebody can actually leave on. The trip folder above is one question.
- `own` now means what its comments have always said, which also widens ADR 0035's escalation:
  renaming a container the assistant made three messages ago is `write` rather than `confirm`. That
  is the same claim as the rest of this — it is the assistant's own output, in a conversation the
  person is watching.
- One more table, and one more thing a conversation carries. `ownedIn` is a single indexed read at
  the start of a turn, and the writes are `onConflictDoNothing` against the primary key, so a resumed
  turn on another instance needs nothing carried to it.
- **The blast radius is a subtree the person named.** The worst case is somebody who approves a
  folder and then stops reading: the assistant fills what it was told to fill. It cannot reach out of
  it, because every argument has to be inside, and it cannot delete anything without asking.
- Auto mode is unchanged. Nothing here can wave a `confirm`, and a `write` in auto mode never asked.

## Alternatives considered

- **A "yes, and stop asking about this tool here" grant, which already exists.** It is keyed by
  `(chat, tool)` and is the wrong shape twice: it is about an operation rather than about a thing, so
  "yes, fill that folder" would also wave every `edit_container` anywhere in the tree — and the
  person has to find and press it, which is a thing to learn rather than a thing that works.
- **A time window — "stop asking for the next five minutes".** Waves calls that have nothing to do
  with what was approved, and expires in the middle of a task for reasons the person cannot see.
- **Widening by ancestry instead: anything under an approved container.** Nearly the same set, one
  climb per call, and wrong at the edges — it would cover a container the _person_ had put in that
  folder themselves, which nobody agreed to.
