# 0110 — A transcript is a document like the others, and a growing value is never a repeated write

- **Status:** accepted
- **Date:** 2026-09-01
- **Amends:** [0009](0009-the-agent-chat-is-a-container.md) — its storage decision, and only that half
- **Follows:** [0049](0049-a-turn-is-a-job-with-a-durable-spine.md), [0051](0051-a-message-is-a-document.md),
  [0037](0037-a-workflow-is-a-graph-over-the-same-operations.md)

## Context

`Note.md` §3.2 carried one exception, written down and argued for:

> **One exception, written down:** the agent's `chat` containers (§8.1) store their messages in SQL
> rather than in a Loro doc.

ADR 0009 gave two reasons for it and both were true on 2026-08-12:

1. **Streaming would be a write per token.** A token is 3 characters, arrives 40 times a second, and
   is worth nothing once the next one has arrived.
2. **The shapes the UI needs** — a node tree with an active-child pointer per level — would be
   modelled inside a CRDT that has no opinion about them.

Neither is true now, and neither stopped being true because of anything to do with chats:

- **ADR 0049 moved the durable write to the round boundary.** A turn already writes at exactly the
  cadence a document does: `appendAgent` upserts once per round, and tokens go out on the `agent`
  channel and are persisted nowhere. The refusal in ADR 0009 was a refusal to persist the _stream_,
  and nothing here persists the stream either.
- **`workflow@1` demonstrated the layout.** A server-authored pointer graph in id-keyed Loro maps,
  read totally, written by the platform, is what `workflows/` has been doing since ADR 0037. A
  transcript is the same shape with different words.

Meanwhile the exception had a cost that grew. `containers/text.ts` needed a branch of its own,
`ws/agent.ts` had to say that the durable node "goes through REST" because a second window could not
be told any other way, the desktop's offline map needed hand-written entries for `chat` and `chats`,
and `chat_message` was the one table whose rows nothing but three files could read.

## Decision

**A chat's content is `chat@1`, an ordinary Loro document.** `chat` and `chat_message` are dropped.

```
nodes : LoroMap<nodeId, { parentId, activeChildId, role, content, status, model, error, context, containerId, createdAt }>
steps : LoroMap<`${nodeId}.${index}`, ChatStep>
meta  : LoroMap        { activeChildId, model, mode, forkOfContainerId, forkAtNodeId, summary, summaryThroughNodeId, createdAt }
```

`container-model/chat-document.ts` holds it, beside `workflow-document.ts` and under the same three
rules: **maps keyed by id, plain values, reading is total**.

What does _not_ move is what was never content. `chat_turn` is a turn in flight (ADR 0049) and
`agent_approval` / `agent_grant` / `agent_owned_container` are a record of what somebody consented to
(ADR 0035, ADR 0094). A `chat_turn` is to a chat what `workflow_run` is to a workflow, and nobody has
ever called that an exception to D2. Their foreign keys now point at `container` rather than at
`chat`, because that is all a chat is.

### The platform is the only writer, and that is now a rule

ADR 0009 promised that "nothing is ever deleted by editing", and it held that promise up with an
**absence**: there was no API that edited a past message. A content document has no such absence —
`ws/sync.ts` accepts an `update` frame from anybody holding `edit`, which on a _shared_ chat would let
a second person rewrite the first one's questions.

So `ContainerTypeDescriptor` gains `serverAuthored`, `chat` sets it, and the sync gateway refuses the
frame. It is not the same claim as `derived`, which is about who decides a container _exists_ and is
advisory in the shell; this one is enforced on the wire. The platform's own writes go through
`CrdtService.mutate` and never pass that guard.

### What changed behind the API

Nothing on the wire. `ChatNode`, `Chat` and `ChatTranscript` are untouched, so `runtime.ts`,
`turns.ts`, the routes and the whole chat plugin did not change. Two things behind it did:

- **"Recent chats" is ordered by the container's `updated_at`**, because there is no `chat` row with a
  timestamp of its own any more. A turn bumps it — and so does a rename, which is a real difference:
  renaming a conversation moves it up the list. That is the uniform answer rather than a second notion
  of "recent" kept for one type.
- **A message's document id is derived**, `sha256("chat-message:" + chatId + ":" + nodeId)`. The
  projection used to claim a message with `update … where container_id is null`, which a row can do
  and a Loro map key cannot: a map write is last-write-wins, so two servers reconciling one chat would
  both win in turn and leave an orphan document. A derived id moves the race somewhere it can still be
  settled atomically — both compute the same id, both insert, and the primary key refuses the second.
  Both halves are in the hash because a fork reuses node ids.

## The rule this is an instance of

**A growing value must never be the unit of a repeated write.**

A `LoroMap` key is a last-write-wins register: the op carries the **whole new value**, because a plain
value is opaque to Loro and it cannot know the new array shares its first twenty entries with the old
one. The log is append-only, and `crdt/service.ts` writes **full-history** snapshots, so what goes in
stays in. A value of size `k·S` written once per round therefore costs `Σ k·S` — quadratic — where one
key per item costs `n·S`.

Measured with `loro-crdt` 1.14.1, a rail of 2 KB steps:

| rounds | one array value | one key per step |
| -----: | --------------: | ---------------: |
|      8 |           73 KB |            17 KB |
|     24 |          602 KB |            51 KB |
|     48 |         2355 KB |           102 KB |

The cost lands in three places, and only the first is transient: the rows written, **the bytes
broadcast to every open window on the path a person is waiting on**, and the snapshot.

There are exactly two knobs:

- **shrink the value** — key the map by id, or make the growing part a real Loro container that diffs;
- **reduce the repeats** — write once when the gesture ends, not once per frame.

The repository had discovered this four times before it was written down, twice from merge semantics
(`workflow-document.ts`, `table/model.ts`'s `setCellText`) and twice from frame rate (excalidraw's
200 ms throttle, the workflow canvas writing on `@node-drag-stop`), and named it neither time. It is
`CLAUDE.md` §3 now.

Two places in this change are the rule applied:

- **`chat@1`'s `steps`** is a map of its own. `content` deliberately is not — `runtime.ts` only assigns
  `state.answer` in its terminal branches, so a node's content is written empty at each round and once
  with the answer at the end. It does not accumulate, so it does not amplify.
- **Excalidraw skips the element under the pointer.** A freedraw stroke accumulates points as the
  pointer moves, so the 200 ms throttle was writing 1, then 2, then 3 … copies of one growing array: a
  20-second stroke cost 1198 KB of updates and 139 KB of permanent snapshot against 33 KB and 46 KB.
  Splitting `points` out is the fix everywhere else and is wrong there — an element is stored as one
  plain value precisely so `reconcileElements` can pick one _whole_ element by `version`, and a
  separately-merging points list would produce a stroke that is half one peer's. So the element
  Excalidraw reports as `appState.newElement` is left out of the throttled writes and written whole on
  pointer-up, which is what `binding.ts` already said it was waiting for.

## Consequences

**§3.2 has no exceptions.** Every container's content is a Loro document.

**A transcript syncs like everything else.** A second window gets the turn over `sync` rather than by
re-reading REST, and the desktop's offline copy comes from the same replication path as a document's.

**`containers/text.ts` gained an exact cache key.** A chat's projection is keyed on the CRDT log
position now, like `document@1`, instead of on `updatedAt` with a 60-second TTL — and the position
makes `documentThrough` wait for this instance to have caught up, which is what stops a second
server's answer being projected from a transcript missing its last turn.

**Full-history snapshots are still what `crdt/service.ts` writes**, and [ADR 0111](0111-an-offline-peers-ancestor-is-not-ours-to-delete.md)
has since settled why: they stay. This ADR guessed the other way — it called shallow snapshots owed
work worth more than anything here, on the strength of one synthetic measurement (4 KB against 393 KB)
and before either half of the question had been checked. Both halves came out against it. A shallow
snapshot deletes the common ancestor an offline peer merges against, which cannot be done safely
without recording where every replica is; and the growth it would have saved is a flat factor of two,
because additive growth is already linear.

The consequence for **this** ADR is that its rule gets heavier rather than lighter. With history kept,
a rewrite is the only unbounded term, so _a growing value must never be the unit of a repeated write_
is what makes additive growth linear rather than a way of making it cheaper.

**The migration is a fold, not an addition**, per the repository's practice: `0000_init.sql` is edited
in place and the ledger stays one row. The diff against the live schema is exactly two tables, three
enums, one index and four retargeted foreign keys — verified by migrating a fresh database from the
folded baseline and comparing `information_schema`.
