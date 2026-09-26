# 0049 — A turn is a job with a durable spine

- **Status:** superseded by [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-20
- **Amends:** [0009](0009-the-agent-chat-is-a-container.md) (the two
  limits at the end of its consequences), [0035](0035-what-the-agent-may-do.md) (an approval is now a
  row), [0037](0037-a-workflow-is-a-graph-over-the-same-operations.md) (its park survives a restart
  for the same reason)

## Context

ADR 0009 closed with two limits, stated plainly as limits rather than oversights: **one running turn
per user**, and **a turn does not survive the process**. Both were right when the agent could only
read and write on its own. Neither survived ADR 0035, which gave a turn the ability to **stop and
wait for a person**.

The failure is specific. A `confirm` operation asks; the question is an in-memory promise; the
question's dialog is on the user's screen. A deploy — or a crash, or a `tsc -b` in development —
takes the process, and what the user sees is a dialog that answers nothing. The turn is gone, the
prompt has no reply, and the operation the person was in the middle of approving has neither happened
nor been refused. `PLAN.md` M10 item 6 puts it exactly right: an approval that dies with a deploy is
worse than one that was never asked, because a question implies somebody is waiting for the answer.

The second limit had aged too. "One turn per user" was never a resource decision — it was what the UI
meant, when there was one composer. There are now three places a turn can start from: the agent
panel, a chat open as a tab, and a workflow. A person with a long research turn running in one chat
cannot ask a quick question in another, and the reason they cannot is a `Map` keyed by user id.

The cost ADR 0009 refused to pay was **writing tokens to Postgres**. That refusal is still right: a
token is 3 characters, arrives 40 times a second, and is worth nothing once the next one has arrived.

## Options

1. **Leave it.** Re-ask after a restart. Honest, and it means the platform's own deploys silently
   destroy work — the one failure a user cannot distinguish from the agent being broken.
2. **Persist the stream.** Every token, every delta, so a reconnecting client can resume mid-sentence.
   This is what ADR 0009 refused and the reasoning has not changed: it is a write per token for a
   value that is stale by the time it is durable.
3. **Persist the round.** A turn is a loop — ask the model, run the tools it asked for, ask again —
   and the boundary between rounds is where its state is _already_ complete: the model's output has
   finished, the tool results are known, and nothing is half-said. Write there, and a restart costs
   at most the round that was in flight.
4. **Make the turn a state machine over a table**, with a row per round and a scheduler walking it.
   Fully durable and a different program: the loop stops being a loop, every local variable becomes a
   column, and the streaming path — which is the whole user-visible value — is the awkward case
   rather than the natural one.

## Decision

**Option 3, with the same machinery ADR 0037 already uses for workflow runs.**

- **A turn is a BullMQ job.** `agent.turn` joins the six existing kinds. The WS frame that used to
  run the turn now writes a row and enqueues; the socket is no longer the thing holding the work.
  A job that was in flight when its worker died is redelivered by the queue, which is the whole of
  "survives a restart" — and, with no Redis, `InlineJobs` degrades exactly as it does everywhere
  else: correct on one instance, and a turn lost with the process, as before.
- **`chat_turn` is the spine.** One row per turn, carrying what a resumed turn cannot rebuild:
  the provider-shaped `messages` so far, the `steps` the timeline has been shown, the partial
  `answer`, the round number, and the two facts that are properties of a turn rather than of a call —
  what the agent has made (`own`) and what it has spent (`pulls`, ADR 0035's pull budget). Written
  **once per round**, never per token.
- **Streaming is unchanged and still ephemeral.** Tokens go out on the `agent` channel as they
  happen; the row is what they are reconciled against, not a replay log. Nothing is replayed on
  reconnect — a client that missed the stream re-reads the transcript, exactly as ADR 0009 says.
- **The agent node is written when the turn starts, not when it settles**, with `status: "running"`,
  and updated per round. This is what makes a reload during a turn show the answer so far instead of
  a prompt with nothing under it. `chat_message` already upserts on `(chat_id, id)`; the status enum
  grows `running` and `awaiting`.
- **An approval is a row.** `agent_approval` replaces the in-memory `Map` of promises: pending,
  approved, declined or expired, with the question and the arguments. `outstanding()` reads the
  table, so it answers correctly on an instance that never asked, and after a restart the question is
  still on the list — which is the failure this ADR exists to fix.
- **A turn that asks parks.** The job records `state: "awaiting"` and returns; the worker is free.
  The answer re-enqueues the turn. This is ADR 0037's park, and it is now the same code: a workflow
  run and a chat turn wait for a person the same way, because they were already asking the same
  question through the same service.
- **A resumed turn does not re-run what it already did.** A tool call whose step is recorded is
  replayed from the step, not executed again — so a restart cannot create the same container twice.
  The interrupted _model_ call is re-made, because its output was never durable.
- **Three interruptions and the turn stops.** `attempts` is on the row; a turn that keeps dying
  settles as `error` saying so, rather than crash-looping a worker for ever.
- **One turn per chat, not per user.** The concurrency rule moves to the chat, which is where the
  reason for it always was: two turns in one conversation would arrive into a shape neither was built
  from. Two chats are two conversations. `agentAbort` and `agentFinalize` already carry a `chatId`;
  the server merely started reading it.
- **Abort and "answer now" go through the row**, not only through an `AbortController`. A turn may be
  running on an instance the pressing browser is not attached to, and the flags are read between
  rounds; the local controller stays as the fast path that stops a stream mid-token.

## Consequences

The two limits at the end of ADR 0009 are lifted, and the sentence that justified them still holds:
tokens are not written to Postgres. What is written is a round, which is the same unit the transcript
already stores — a turn's durable state is now the same shape as its history.

**A turn can be watched from anywhere.** Because the work is a job and the events go over the bus,
the browser that started a turn, a second window, and an instance that has never seen the request all
show the same thing. That was already true within one process; it is now true of the deployment.

**A restart is visible rather than silent.** A resumed turn re-makes the model call it lost, so the
answer may be worded differently from the fragment that was on screen. That is a real seam and the
alternative — persisting the fragment and stitching — buys a smoother lie.

**The cost is a write per round.** Six rounds, a few hundred kilobytes worst case with tool detail
included, per turn. Measured against a `chat_message` row per turn it is a real increase and a small
absolute number.

**A question is withdrawn when nothing is waiting for it any more.** Stopping a parked turn expires
its request rather than leaving it on screen: being asked to decide something that cannot happen is
worse than not being asked, because the answer would reasonably be expected to matter.

**A dropped turn is picked up only after a minute of silence.** A turn writes at every round boundary,
so a minute of nothing means either a very slow model round or a worker that is gone — and with Redis
the queue answers that question properly and the sweep is skipped entirely. Without it, one instance
is the only instance, and the wait is what keeps a slow round from being run twice.

**Two dev stacks on one Redis had to be separated.** `QUEUE_PREFIX` exists because of this ADR: the
prefix was derived from `NODE_ENV`, so a second development stack pointed at the mock model shared
every queue with the one pointed at the real gateway, and a turn enqueued by one was as likely to be
run by the other. It presents as the agent ignoring its own configuration.

**A tool call that was in flight when the process died is the one unhandled case.** Its step was
never recorded, so the resumed turn runs it again. Every operation the registry offers is a single
statement or an idempotent upsert, so "twice" is at worst a duplicate container with a duplicate
name — visible, and reversible by the person. Making it exactly-once would mean a write-ahead record
per call, which is a bigger machine than the failure justifies.

Reversing this is deleting a table and a job kind: the runtime keeps its loop, and the WS hub goes
back to awaiting it. Nothing above the agent learned that a turn is durable.
