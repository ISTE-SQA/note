# 0160 — Steering a running turn

- **Status:** superseded by [0074](0074-a-turn-is-drawn-as-it-happened-and-can-be-steered.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-15
- **Follows:** [ADR 0049](0049-a-turn-is-a-job-with-a-durable-spine.md) — a turn is a job with a row;
  [ADR 0095](0095-a-turn-says-things-before-it-answers.md) — narration is a row

## Context

The user asked for four changes to how a turn behaves while it runs:

1. **Sending while the agent works.** The composer was shut for the length of a turn, so the only way
   to correct a turn going the wrong way was Stop, which throws away every round that was right.
2. **Reopening a chat mid-turn.** A chat reopened while its turn was running showed no steps until
   the turn finished.
3. **The prompt's bubble.** When a turn settled, the prompt's bubble emptied until the chat was
   opened again.
4. **Nothing on screen before an approval.** When the agent was writing a call such as a create, the
   first sign of it was the approval dialog.

## Decision

1. **Steering is queued on the turn and read at a round boundary.**
   - A message sent while a turn runs becomes an `agentSteer` frame. `AgentTurns.steer` appends it to
     `chat_turn.steering`, a jsonb column added by migration `0001_chat_turn_steering.sql`. It is a
     column, like `cancelled` and `finalizing`, because the frame may reach an instance that is not
     carrying the turn.
   - At each round boundary the runtime takes the queue under a row lock. Each message is handed to
     the model as a user message and recorded as a `steer` step, a row on the rail.
   - A round that was about to be the answer instead becomes narration, and the loop runs another
     round.
   - A finishing round does not read the queue.
   - Later turns see steering folded into the prompt it followed.
2. **Nothing written is lost.**
   - Whatever is still in the queue when the turn settles (done, error, or stopped) comes back in the
     delete's `RETURNING` and starts the next turn. That turn's prompt node carries the first message's
     id, which is the id the window drew it under.
   - A steer that finds no running turn starts a turn itself. "Stop, do this instead" therefore works
     as expected.
3. **A reopened conversation reads its transcript again.**
   - Sessions are cached for the life of the page, and `load` used to return immediately the second
     time. A reopened chat was drawn from a tree without the running turn's node, and every frame for
     that node was dropped.
   - `load` now re-reads and merges, and a frame for an unknown node triggers a re-read before the turn
     is revived.
   - `shell.reconnected` re-reads every open session, because the socket has no replay.
4. **The prompt's page is not blanked by settling.**
   - `importMessageTables` wrote the page's text into the body cache even when it had converted nothing.
     A just-subscribed document can read as empty at that moment, and `??` does not fall back from `""`.
   - The cache is now written only after a real conversion, and the bubble falls back from an empty body
     to the message's own text.
   - A browser A/B on the mock provider did not reproduce the empty bubble with the old code, so this
     fix is reasoned rather than observed. The desktop copy's lagging document is the likeliest path.
5. **A call has a row as soon as its name is known.**
   - The provider emits `toolStart` when a streamed call's name first arrives. The runtime emits a
     `running` tool step for it, and `callTool` fills in the same row under the same `callId`.

## Consequences

- The composer shows Send next to Stop while a turn runs. A queued message shows under the conversation
  until the agent reads it.
- An older client ignores the `steer` step (`chatStepsSchema` drops unknown kinds) and the `toolStart`
  row (it is an ordinary tool step). An older server rejects `agentSteer` as an unknown frame, which the
  shell reports as an error.
