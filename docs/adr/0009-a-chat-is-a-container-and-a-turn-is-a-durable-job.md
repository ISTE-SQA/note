# 0009 — A chat is a container with a platform-written transcript, and a turn is a durable job

- **Status:** accepted
- **Date:** 2026-08-12
- **Revised:** 2026-08-20
- **Absorbs:** 0049, 0051
- **Related:** [0110](0110-a-growing-value-is-never-the-unit-of-a-repeated-write.md), [0074](0074-a-turn-is-drawn-as-it-happened-and-can-be-steered.md), [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0050](0050-the-assistant-remembers-in-a-summary-and-a-memory-document.md), [0052](0052-a-platform-type-can-have-a-plugins-face.md), [0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md)

## Context

`Note.md` §8.1 asks for an agentic chat: streaming answers, visible thinking, tool-call history, a
model selector, and the power to create and edit containers on the user's behalf. The UI is modelled
on volz-tool, whose chat is a **tree** — editing a prompt or retrying an answer produces another
_version_ of that turn, walked with a `< 1/2 >` switcher, and any message can be forked into a new
conversation.

Three things had to be settled: where a conversation lives, what stores it, and what happens to a
turn when the process running it dies. §8 makes the agent a _core platform feature, not a plugin_:
its tools are the platform's API and its authority is the user's whole ACL, which no plugin may be
handed (§2.4).

A turn is a loop — ask the model, run the tools it asked for, ask again — and it may stop and wait
for a person ([0035](0035-what-the-agent-may-do-and-where-it-is-asked.md)). A token is 3 characters, arrives 40 times a second and is worth
nothing once the next one has arrived; the round boundary is where a turn's state is already
complete.

## Options

- **A chat as shell state** (a thing in a panel, persisted like the layout). Throws away the sidebar
  row, ACL, sharing, search, export, tab and URL — and a conversation about your work turns out to be
  worth keeping and finding.
- **A chat as a plugin.** Impossible on the platform's own terms: see §2.4 above.
- **Persist the stream**, so a reconnecting client resumes mid-sentence. A write per token for a value
  that is stale by the time it is durable.
- **A turn as a state machine over a table**, a row per round and a scheduler walking it. Fully
  durable, and the loop stops being a loop; streaming becomes the awkward case.

## Decision

### A conversation is a container of type `chat`

`chat` is in the registry's built-in floor beside `directory`, owned by `note.core`
(`containers/registry.ts`). It is drawn by the chat plugin through `renders: ["chat"]`
([0052](0052-a-platform-type-can-have-a-plugins-face.md)); the runner, the tools and the transcript stay the platform's. A chat is
creatable in any folder and `contains: ["document"]`. It is not copyable.

A chat with no place of its own goes to the user's chosen folder (`UserSettings.defaultChatFolderId`),
or to a `Chats` directory at the top of their private tree, adopted if one exists and made on first
use otherwise (`ChatService.home`, see [0050](0050-the-assistant-remembers-in-a-summary-and-a-memory-document.md)).

### The transcript is a tree in `chat@1`, and only the platform writes it

A chat's content is `chat@1`, an ordinary Loro document (`container-model/chat-document.ts`):

```
nodes : LoroMap<nodeId, { parentId, activeChildId, role, content, status, model, error, context, containerId, createdAt }>
steps : LoroMap<`${nodeId}.${index}`, ChatStep>
meta  : LoroMap        { activeChildId, model, mode, forkOfContainerId, forkAtNodeId, summary, summaryThroughNodeId, createdAt }
```

- The visible conversation is the path from `meta.activeChildId` down the `activeChildId` pointers.
  **Edit and retry are one operation** — send again with the same parent, producing a sibling — and
  the version switcher walks those siblings. **Switching is one pointer write.** **Forking** copies
  the active path down to a node into a new chat, reusing node ids and recording where it came from.
- **Nothing is ever deleted by editing.** That is what makes editing safe to do casually.
- **Maps keyed by id, plain values, reading is total.** `readChatTranscript` never throws; a node or
  step this build cannot parse is dropped, not the conversation. `steps` is a map of its own rather
  than an array on the node because a growing value must never be the unit of a repeated write
  ([0110](0110-a-growing-value-is-never-the-unit-of-a-repeated-write.md)).
- **`serverAuthored`.** The `chat` descriptor sets it and `ws/sync.ts` refuses a client `update`
  frame for it. Without it, anyone holding `edit` on a shared chat could rewrite the other person's
  questions. The platform writes through `CrdtService.mutate`, which never passes that guard.
- "Recent chats" is ordered by the container's `updated_at`, so a rename moves a chat up the list.

### Streaming is not storage

Tokens, thinking and tool progress go out on the `agent` WS channel as ephemeral events and are
persisted nowhere. The durable half is written at round boundaries and reaches every window by
`sync`, like any document. **Nothing is replayed on reconnect**; a client that missed the stream
reads the transcript.

### A turn is a BullMQ job with a durable spine

- **`agent.turn` is a job kind.** The WS frame writes a row and enqueues; the socket does not hold
  the work. A job in flight when its worker died is redelivered by the queue. Without Redis,
  `InlineJobs` degrades as everywhere else ([0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md)): correct on one instance, and a turn is
  lost with the process.
- **`chat_turn` is a turn in flight** (`db/schema.ts`): the provider-shaped `messages` so far, the
  `steps` shown, the partial `answer`, the `round`, `attempts`, `created`, `pullsSpent`,
  `awaitingApprovalId`, the `cancelled` and `finalizing` flags and the `steering` queue
  ([0074](0074-a-turn-is-drawn-as-it-happened-and-can-be-steered.md)). Written **once per round**, never per token. Deleted when the turn settles; the
  transcript is what survives.
- **The agent node is written when the turn starts**, with status `running`, and updated per round,
  so a reload mid-turn shows the answer so far.
- **A turn that asks parks.** It records `awaiting` and returns, freeing the worker; the answer
  re-enqueues it. A workflow run parks the same way through the same service.
- **A resumed turn does not re-run what it did.** A tool call with a recorded step is replayed from
  the step. The interrupted model call is made again, because its output was never durable.
- **Three interruptions and the turn stops** (`maxAttempts` in `turns.ts`), settling as `error`
  rather than crash-looping a worker.
- **One turn per chat**, enforced by a unique index on `chat_turn.chat_id` — not a check in the hub,
  because two instances can accept two frames at once. Two chats are two conversations.
- **Stop and "answer now" go through the row**, read between rounds, because the turn may run on an
  instance the pressing browser is not attached to. The local `AbortController` is the fast path
  that also stops a stream mid-token.
- `chat_turn`, `agent_approval`, `agent_grant` and `agent_owned_container` stay SQL: they are a turn
  in flight and records of consent, not content. Their foreign keys point at `container`.

### Every message is also a document

When a message settles, `ChatMessageProjection` (`agent/message-projection.ts`) writes it into an
ordinary `document` container under its chat and records the id on the node (`containerId`).

- **Both halves of a turn**, told apart by icon only (`message-square`, `sparkles`).
- **Titled by what is in it:** a heading the message gave itself, else its first line, else the
  columns of the table it consists of. Not after the question — the question is a document too,
  directly above it. Tables are cut out before the first line is taken.
- **Settled, not in flight.** An `error` or `aborted` turn still gets one if it said anything.
- **Created once, never rewritten, moved or deleted** — not when a prompt is edited into a new
  version, not when the branch switches. A document may have been filed, embedded or annotated by
  then, and no projection may delete somebody's work because they pressed "ask again".
- **The id is derived**: `sha256("chat-message:" + chatId + ":" + nodeId)`. Two servers reconciling
  one chat compute the same id and the primary key refuses the second insert; a Loro map key cannot
  be a claim, because a map write is last-write-wins. Both halves are hashed because a fork reuses
  node ids.

**The transcript is the authority; the document is the artefact.** The version switch, the fork and
the model's history read `chat@1`. The document is a one-way mirror of one message: editing it does
not rewrite history, and history does not overwrite the edit.

**The conversation renders the document**, read for the whole chat in one `getContents`
(`plugins/chat/src/components/ChatView.vue`). The case that decided it is the table: a model answers
with pipe syntax, which is an import format ([0001](0001-a-document-is-markdown-source-in-one-dialect.md)), and the message gets the same
conversion a page gets — `table.fromCells`, a real `table` container and an embed where the pipes
were. It runs only in the window that asked the question (`plugins/chat/src/lib/message-tables.ts`);
two windows replacing one range of a `LoroText` would make two tables. If that window is gone, the
document plugin's importer converts the table the next time anyone opens the message.

### The agent acts as the user

Every operation takes the requesting user's id and goes through `requirePermission` like a REST
call. There is no agent principal and no service account, so "the agent read something I cannot" is
not a failure mode that exists. What it may do on top of the ACL is [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md).

## Consequences

- A chat is a first-class citizen: a sidebar row, an ACL, a URL, a tab, search and export. A message
  is too: a tree row, link, embed, backlink, search hit and export, with its ACL inherited from the
  conversation — with no new mechanism.
- **A conversation is findable twice**: as the chat, whose text projection joins every node, and per
  message document. Unlike sections, message documents are indexed; they are the only copy of a
  message at the granularity somebody wants to find.
- **A retried turn leaves its documents behind**, under the chat, as what was said at the time. They
  are deleted by hand.
- **A restart is visible, not silent.** A resumed turn re-makes the model call it lost, so the answer
  may be worded differently from the fragment on screen. Persisting the fragment and stitching buys a
  smoother lie.
- **A dropped turn is picked up after a minute of silence** (`droppedAfterMs`) when there is no Redis.
  A turn writes at every round boundary and after every tool result, so a minute of nothing means a
  very slow round or a dead worker; with Redis the queue answers that and the sweep is skipped.
- **A tool call in flight when the process died runs twice.** Its step was never recorded. Every
  registry operation is a single statement or an idempotent upsert, so the worst case is a duplicate
  container, visible and reversible. Exactly-once would need a write-ahead record per call.
- **`QUEUE_PREFIX` separates two dev stacks on one Redis.** Derived from `NODE_ENV` alone, a stack on
  the mock model and one on the real gateway shared every queue, and a turn enqueued by one was run by
  the other. It presents as the agent ignoring its own configuration.
- The cost of durability is a write per round: a few hundred kilobytes worst case per turn, with tool
  detail.

## History

- 2026-08-12 — A chat is a core container type with a message tree in SQL rows (`chat`,
  `chat_message`), rendered as a shell core view; one running turn per user; a turn died with the
  process.
- 2026-08-20 — A turn became a BullMQ job with a `chat_turn` row per round; approvals became rows;
  one turn per chat (was ADR 0049).
- 2026-08-20 — Each settled message is written into a document under its chat, and the conversation
  renders the document (was ADR 0051).
- 2026-08-20 — The chat is drawn by the chat plugin rather than a shell core view (see [0052](0052-a-platform-type-can-have-a-plugins-face.md)).
- 2026-09-01 — The transcript moved into `chat@1`; `chat` and `chat_message` dropped; `serverAuthored`
  added; message document ids derived by hash (see [0110](0110-a-growing-value-is-never-the-unit-of-a-repeated-write.md)).
