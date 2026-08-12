# 0009 — The agent's chat is a container with a server-owned message tree

- **Status:** accepted
- **Date:** 2026-08-12

## Context

Milestone 6 owes `Note.md` §8.1: an agentic chat with streaming answers, visible thinking, tool-call
history and a model selector, which knows the view group it belongs to and can create and edit
containers on the user's behalf. The UI is to be modelled on volz-tool, whose chat is a **tree** —
editing a prompt or retrying an answer produces another _version_ of that turn, walked with a
`< 1/2 >` switcher, and any message can be forked into a new conversation.

Two questions had to be settled before any of that could be built: **where a conversation lives**, and
**what stores its messages**.

Neither has an obvious answer here. Every other kind of content in Note is a container whose content
is a Loro document (§3.2, D2), edited concurrently by browsers with the server as a full peer. A chat
is not that: the agent is the only author of an answer, a turn lands whole or not at all, and the
branching the UI needs is a pointer flip rather than a text merge. Meanwhile §8 says the agent is a
_core platform feature, not a plugin_ — which rules out the mechanism every other content type uses.

## Options

### Where a conversation lives

1. **Shell state.** A chat is a thing in a panel, persisted per user like the layout (ADR 0008).
   Simple, and it throws away everything the platform already does: no sidebar row, no ACL, no
   sharing, no search, no export, no tab, no URL. A conversation about your work turns out to be
   worth keeping and worth finding, and this makes it the one artefact in the system that is neither.
2. **A container of type `chat`.** Everything above comes for free, at the cost of a core-owned
   container type — a category the platform did not have, since `directory` was previously the only
   built-in and it is pure structure.
3. **A plugin.** Consistent with every other type, and impossible on the platform's own terms: the
   agent's tools _are_ the platform's API, and its authority is the user's whole ACL. Handing that to
   a plugin breaks the rule that no plugin ever gets more than its own container types (§2.4).

### What stores the messages

1. **A Loro document per chat**, like every other container's content. Gives live multi-window sync
   for free. But the concurrency it manages does not exist here — two people do not type into one
   answer — and the shapes the UI needs (a node tree with an active-child pointer per level) would be
   modelled inside a CRDT that has no opinion about them. Worse, token-level streaming would either
   be a CRDT update per token, persisted forever in the update log, or a second channel anyway.
2. **Normalised SQL rows** the platform owns: one `chat` row per container, one `chat_message` row
   per node, with `parent_id` and `active_child_id`.
3. **One JSON blob per chat**, like the layout document. Rewriting a whole transcript per turn is
   fine at ten messages and not at five hundred, and a fork wants to copy a _prefix_ — which is a
   query in option 2 and a full read-modify-write here.

## Decision

**A container of type `chat` (option 2), whose messages are normalised SQL rows (option 2).**

- `chat` joins `directory` in the container registry's built-in floor, owned by `note.core`. It is
  the first container type the _platform_ renders: `components/plugin/core-views.ts` maps it to a
  component in the shell's own bundle, mounted without a shadow root, because the isolation exists to
  hold third-party code at arm's length and this is not that.
- The transcript is a tree. `chat_message` carries `parent_id` (the message it follows) and
  `active_child_id` (which child the conversation currently continues with); the visible conversation
  is the path from `chat.active_child_id` down the pointers. **Edit and retry are one operation** —
  send again with the same parent, producing a sibling — and the version switcher walks those
  siblings. **Switching is one UPDATE.** **Forking** copies the active path down to a node into a new
  chat container, reusing node ids (they are unique per chat) and recording where it came from.
- Nothing is ever deleted by editing. That is the property that makes editing safe to do casually,
  and it is the reason the tree is worth its extra column.
- **Streaming is not storage.** Tokens, thinking and tool progress go out on the `agent` WS channel
  as ephemeral events, like presence; the node that lands in the tree when the turn settles is the
  durable half and is pushed to _every_ socket of that user, so a second window is never left holding
  half a conversation. Nothing is replayed on reconnect: the transcript is re-read over REST instead.
- **The agent acts as the user.** Every tool takes the requesting user's id and goes through
  `requirePermission` like a REST call. There is no agent principal and no service account, so
  "the agent read something I cannot" is not a failure mode that exists.
- The guardrails of §8 — drafts only, no internet — are enforced by **absence**: there is no send
  tool, no fetch tool and no HTTP client in `agent/tools.ts`. They are also stated in the system
  prompt, because a model that knows it cannot send mail says so, while a model that merely finds no
  tool apologises for a technical failure.

## Consequences

A chat is a first-class citizen: it has a row in the sidebar, an ACL, a URL, a place in search (the
index gets a `chat` branch that reads every node, including versions nobody is looking at any more),
and it opens as a tab as readily as in the panel — the panel is convenience, not privilege.

The platform now has a container type whose content is **not** a CRDT. That is a real exception to
D2 and the reason this ADR exists. It is contained: `search`, `export` and the projection all key off
the type, the chat tables are only touched by `ChatService`, and no plugin can reach either.

Two consequences are worth stating plainly because they are limits, not oversights:

- **One running turn per user.** Not a resource limit — it is what the UI means. The composer is
  disabled while an answer streams, and a second turn started behind the first would arrive into a
  conversation whose shape it was not built from.
- **A turn does not survive the process.** If the server restarts mid-answer, the partial answer is
  lost and the user's prompt is left with no reply; asking again is the recovery. Persisting a
  half-finished turn would mean writing tokens to Postgres, which is the cost this design exists to
  avoid. A `chat_message` with `status: "error"` is written for every failure the turn _can_ observe.

A chat started from the panel lands in a `Chats` directory in the private root, created on first use
and found by title. A conversation per question at the top level fills the sidebar within a week; a
directory the platform _owns_ — unrenamable, unmovable — would be worse than the occasional second
folder somebody's tidying creates.

Reversing the storage decision is a migration and one service; reversing "a chat is a container"
would mean giving up the sidebar, sharing, search and tabs for chats, and is not a thing to do by
halves.
