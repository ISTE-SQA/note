# 0050 — The assistant remembers in two places: a summary per chat, and a Memory document beside the chats

- **Status:** accepted
- **Date:** 2026-08-20
- **Revised:** 2026-09-15
- **Absorbs:** 0165
- **Related:** [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md), [0036](0036-a-containers-text-is-its-plugins-answer.md), [0057](0057-the-assistant-writes-workflows-and-learns-how-from-skills.md), [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0052](0052-a-platform-type-can-have-a-plugins-face.md)

## Context

Two failures with one root: the assistant has no memory outside the messages it is handed.

**A long conversation stops working.** The whole active path is flattened into the request. Twenty
turns about a document and the provider answers 400 — at the moment the conversation is most
valuable, with an error about tokens that no user caused and none can act on.

**Nothing survives a conversation.** "Call me by my first name", "our invoices live in
Finance/2026", "I write in British English" — each had to be said again in every new chat.

The usual answer is a vector store, an embedding model, a retrieval step per turn and a memory the
user cannot see or correct. That fits this platform badly, because here **everything is a
container**: visible in the tree, searchable, editable, covered by one ACL.

## Options

- **Truncate the oldest messages.** Silently loses the beginning, which is where "what we are doing
  and why" was said.
- **Summarise on every turn.** Always current, and pays for the summary every time.
- **A sliding window with a tokenizer per model.** LiteLLM fronts several deployments and one count
  would be wrong for most of them.
- **A `memory` table with embeddings.** A second private store the user cannot read, edit, or delete
  a line of.

## Decision

### Compaction: summarise the older part once, and keep the summary

- A chat carries `summary` and `summaryThroughNodeId` in the `meta` map of `chat@1` ([0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)).
  When the path since the summary plus the summary is longer than `compactionBudget` (25 000
  characters, `agent/runtime.ts`), the turn asks the model — once, with no tools — to summarise
  everything except the last `keepVerbatim` (5) messages, stores it, and from then on sends
  `summary + the tail`. The next compaction summarises the summary plus what came since, so the cost
  is one call per threshold crossing, not per turn.
- **The budget is characters, not tokens**, and deliberately conservative. It is a threshold for
  "long enough to be worth summarising", not an attempt to fill a context window.
- **A summary whose node is no longer on the active path is not sent**: it describes a branch the
  conversation has been switched away from.
- **A summary that cannot be produced does not fail the turn.** The conversation is sent as it is.
- **The summary is visible.** The client gets a `summarised` event and the transcript shows the
  summary above the oldest message still sent, collapsed by default. A conversation that quietly
  forgot its first half is one whose answers cannot be understood.

### Memory: an ordinary document the user owns

- **Memory is a `document` called `Memory`**, found by `UserSettings.memoryContainerId`
  (`agent/memory.ts`). The pointer is checked on every use; a document that has been trashed or has
  stopped being readable counts as absent.
- **It is made by `remember` and never by reading.** A turn that looks and finds nothing leaves
  nothing behind.
- **It is made in the chat folder** (`ChatService.home`: the user's chosen folder, or the `Chats`
  folder). The private root is the top of the sidebar and where a person keeps their work; a document
  the assistant made for itself belongs beside the conversations it came from.
- **Unless somebody else reaches that folder.** A chat folder can be any folder, and a share travels
  down the tree. A memory in a shared folder would be readable by others, and with `edit` they could
  change what somebody else's assistant is told on every turn. If the folder has a grant on it or
  above it, the memory goes in the private root.
- **Placement is decided once**, when the document is made. Moving it anywhere in the user's tree
  keeps it working, and an existing memory is not moved when the chat folder changes.
- **Its projected text ([0036](0036-a-containers-text-is-its-plugins-answer.md)) is in the system message on every turn, capped at
  `memoryLimit` (4000 characters).** A memory that grows without bound is a per-turn tax paid in the
  context window compaction protects.
- **`remember` is a `write`** ([0035](0035-what-the-agent-may-do-and-where-it-is-asked.md)): it appends one line, and in ask mode asks like any
  write. It is not `confirm` — appending a line to a document the user can edit does not deserve a
  dialog every time.
- **Forgetting is editing.** There is no `forget` operation. A line is deleted by deleting it, by the
  person or by the agent with the document tools.
- **How to use it is a skill** (`keep-something-for-later` in `agent/skills/platform.ts`,
  [0057](0057-the-assistant-writes-workflows-and-learns-how-from-skills.md)): what will still be true next week, written when the person says it rather than
  when it is inferred. A model told memory is a small list writes short lines to it.

### The chat folder, and the preferences it depends on

- **`home` adopts a `Chats` directory already at the top of the tree** — by title and type — before
  making one. An absent or stale pointer is not proof there is no folder.
- **The chat manifest declares `defaultChatFolderId` and `defaultAgentMode`** under
  `platform.preferences` ([0052](0052-a-platform-type-can-have-a-plugins-face.md)). Undeclared, the plugin's writes were dropped with a console
  warning, the toolbar still said "New chats go to …", and the first chat made a second `Chats`
  folder.
- **`core.preferences.set` rejects an undeclared key** (`client/src/state/plugins.ts`) instead of
  filtering it, so a caller cannot report success for a write that never happened, and
  `manifests.test.ts` checks that every preference a plugin's source reads or sets is declared.

## Consequences

- The assistant's memory is **a thing in the user's tree**: it shows up in search, can be read by the
  person it is about, and correcting it is editing a document rather than filing a bug. It can be
  moved, renamed, exported or deleted, and a missing one is made again.
- **Compaction is a model call the user did not ask for**, inside their turn. That is the price of the
  conversation continuing at all.
- **A summary is lossy, and says so.** Only what is sent to the model is shortened; the transcript and
  every version in it are unchanged.
- **Two things compaction does not fix.** A single message larger than the budget cannot be compacted
  away, because the tail is kept verbatim. And a turn that fetches six large containers grows inside
  itself; what bounds that is the pull budget, the per-result caps and the runtime's `roundsBudget`,
  not this.
- A user who picks a shared folder for chats gets their memory in the root. That is inconsistent and
  deliberate: putting the memory where others can read it is the owner's decision, by moving it.
- Remembering something for the first time can also make the `Chats` folder, where the first chat
  would have gone anyway. A folder the user made and called `Chats` is adopted too.

## History

- 2026-08-20 — Compaction into a stored summary; memory as a `Memory` document in the private root,
  written by `remember`; the "Remembering" instructions were fixed system-prompt text.
- 2026-08-29 — The "Remembering" text became the `keep-something-for-later` skill (see [0057](0057-the-assistant-writes-workflows-and-learns-how-from-skills.md)).
- 2026-09-01 — The summary moved from `chat` columns into `chat@1`'s `meta` map (see [0110](0110-a-growing-value-is-never-the-unit-of-a-repeated-write.md)).
- 2026-09-15 — A new memory is made in the chat folder unless that folder is shared; `home` adopts an
  existing `Chats` folder; chat preferences declared and undeclared keys rejected (was ADR 0165).
