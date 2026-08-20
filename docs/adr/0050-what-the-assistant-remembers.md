# 0050 — What the assistant remembers

- **Status:** accepted
- **Date:** 2026-08-20
- **Builds on:** [0009](0009-the-agent-chat-is-a-container.md) (the transcript is a tree of rows),
  [0035](0035-what-the-agent-may-do.md) (every operation has a class),
  [0036](0036-a-containers-text-is-its-plugins-answer.md) (the projection door),
  [0049](0049-a-turn-is-a-job-with-a-durable-spine.md) (a turn is durable)

## Context

`PLAN.md` M10 item 7 is two failures with one root: the assistant has no memory outside the messages
it is handed.

**A long conversation stops working.** `buildMessages` flattens the whole active path into the
request. Twenty turns about a document, each carrying an answer of a few hundred words, and the
provider answers 400 — at the moment the conversation is most valuable, and with an error about
tokens that no user caused and none can act on.

**Nothing survives a conversation.** "Call me by my first name", "our invoices live in Finance/2026",
"I write in British English" — each has to be said again in every new chat. The one thing a personal
assistant is expected to do, it cannot.

Both are usually solved with machinery the size of a product: a vector store, an embedding model, a
retrieval step per turn, a memory that the user cannot see and cannot correct. That is a poor fit for
this platform in particular, where **everything is a container**: visible in the tree, searchable,
editable, shareable or not, and covered by one ACL.

## Options

### Compaction

1. **Truncate the oldest messages.** One line of code, and the conversation loses its beginning
   silently — which is exactly where "what we are doing and why" was said.
2. **Summarise the oldest messages, once, and keep the summary.** One extra model call, amortised over
   every later turn, and the summary is a fact about the chat that can be stored beside it.
3. **Summarise on every turn.** Always current, and it pays for the summary again every time.
4. **A sliding window with a token counter per model.** Correct in principle and needs a tokenizer per
   deployment; LiteLLM fronts several and the count would be wrong for most of them.

### Memory

1. **A `memory` table with embeddings and a retrieval step.** The standard answer. It is also a second
   private store the user cannot read, cannot edit, and cannot delete a line of.
2. **A container the user owns.** A document called `Memory` in their own root, read into the prompt
   and written by an operation. Visible in the sidebar, editable by hand, searchable, deletable, and
   subject to the same ACL as everything else.
3. **Per-chat only** — no cross-chat memory at all, and the feature does not exist.

## Decision

**Compaction: option 2. Memory: option 2.**

- **A chat carries a summary of everything before a point.** `chat.summary` and
  `chat.summary_through_node_id`. When the flattened path is longer than a budget, the turn asks the
  model — once, with no tools — to summarise everything except the last few exchanges, stores it, and
  from then on sends `summary + the tail`. The next compaction summarises the summary plus what has
  been said since, so the cost stays one call per compaction rather than one per turn.
- **The budget is characters, not tokens**, and it is deliberately conservative. There is no tokenizer
  that is right for every deployment behind LiteLLM, and a wrong count is worse than a rough one: this
  is a threshold for "long enough to be worth summarising", not an attempt to fill a context window to
  the brim.
- **The summary is visible.** It goes to the client on the chat, and the transcript renders it above
  the oldest message it still has — because a conversation that quietly forgot its first half, with no
  sign, is a conversation whose answers cannot be understood.
- **Memory is a document** (`Memory`, in the user's own root, made on first use, pointed at by
  `UserSettings.memoryContainerId` exactly as the `Chats` folder is). Its **projected text** (ADR 0036)
  is part of the system message on every turn, capped; a `remember` operation appends a line to it.
- **`remember` is a `write`.** It changes something in the user's tree, so in `ask` mode it asks like
  any other write. It is not `confirm`: appending a line to a document the user can edit is not the
  kind of thing that deserves a dialog every time.
- **Forgetting is editing.** There is no `forget` operation: the memory is a document, it is in the
  sidebar, and a line is deleted by deleting it. The agent can edit it with `edit_container` like any
  other document, which the system message says.
- **The cap is stated in the prompt.** A model told that memory is a small list writes short lines to
  it; one that is not told writes an essay into the thing that is read on every turn.

## Consequences

The assistant gains a memory that is **a thing in the user's tree**. It shows up in search, it can be
read by the person it is about, and correcting it is editing a document rather than filing a bug. It
is also, for the same reason, subject to everything else the platform already does: it can be moved,
renamed, exported, or deleted, and the pointer treats a missing one as absent and makes another.

Memory is per user and never shared. It is read into every turn, which is why it is capped: a memory
that grows without bound turns into a per-turn tax on every conversation, paid in the context window
that compaction exists to protect.

**A compaction is a model call the user did not ask for.** It happens inside their turn, costs a few
seconds on a slow deployment, and is charged to whatever budget the deployment has. That is the price
of the conversation continuing at all, and it is paid once per threshold crossing rather than per
turn.

**A summary is lossy, and says so.** What is kept verbatim is the last few exchanges; everything
before them is a paragraph. A user who needs the exact words has them — the transcript is unchanged
and the tree still holds every message, including versions nobody is looking at. Only what is _sent
to the model_ is shortened.

**Two things compaction does not fix**, and both are worth saying because they look like the same
problem. A **single message** larger than the budget cannot be compacted away — the tail is kept
verbatim, and one enormous paste is the tail. And compaction is about the **conversation**, not about
one turn's tool results: a turn that fetches six large containers grows inside itself, and what bounds
that is the pull budget and the per-result caps, not this.

Reversing either is small: compaction is one branch in the turn's setup and two columns; memory is a
pointer, an operation, and a block in the system message.
