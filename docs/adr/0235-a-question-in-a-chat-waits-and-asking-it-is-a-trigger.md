# 0235 — A question in a chat waits for its answer, and asking it is a trigger

- **Status:** accepted
- **Date:** 2026-12-18
- **Related:** [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0009](0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md), [0053](0053-a-notification-is-something-you-asked-for.md), [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md)

## Context

When the assistant needs a yes in a chat, its turn parks on an `agent_approval` row and the question is
drawn on the turn's rail (ADR 0035). Three things were wrong with it, all reported on 2026-12-18.

- **It lapsed after ten minutes.** The heartbeat's sweep refused it on the person's behalf, and the
  turn settled. Somebody who wanted to answer the next morning found the turn over.
- **Nothing told you it was asked.** A question is only useful if the person sees it. ADR 0053 removed
  the old `workflow.approval` notification because nobody had asked for it, and no workflow could ask
  for one instead: there was no trigger.
- **It was half scrolled into view.** Covered in Consequences, as it is not a decision.

A RocketChat message already does what the person wants: a workflow on `rocketchat.message` notifies,
"Mark read when opened" is on, and the notification is read the moment the room is in front. A
question should work the same way, through the same parts.

## Options

- **An approval as a container, a child of the chat.** Its parent would be the chat, so the
  read-by-looking rule would be exact. But a container needs the full contract (`toText`, ACL, a place
  in the tree, the trash), and a question is a row that ends in minutes or days. Rejected as too heavy
  for what it buys.
- **A notification raised by the platform.** ADR 0053 says only a workflow notifies. Rejected.
- **An event about the chat.** A platform trigger, delivered like `workflow.finished`, whose
  `container` is the chat. Chosen.

## Decision

### A chat's question has no lifetime

`agent_approval.expires_at` is null for a question with a chat (migration `0019`). The sweep only
reaches rows with an expiry, so it never refuses one. The question stays until one of these ends it:

- the person answers it, in any window, on any instance;
- the person presses Stop, which withdraws it (ADR 0035);
- the chat is deleted, which cascades the row.

The parked turn is `awaiting`, not `running`, so the heartbeat's stale-turn sweep does not touch it
either. A restart or a deploy changes nothing: the row is the question, and `outstanding()` lists it.
`expiresAt` on the wire is nullable. No window reads it, so an older shell is not misled.

A workflow's `ask` node keeps the ten minutes. Nobody is watching a graph parked on a person, and its
run history should say that nobody answered.

### Asking is the trigger `agent.approvalRequested`

A platform trigger, "Assistant asks for approval". The approval service tells its listeners about every
new row once (`onAsked`), and the subscriptions deliver it:

- **To the person the question is put to, and to nobody else.** Delivery is per user (ADR 0037), so in
  a shared chat a colleague's workflow does not hear your questions.
- **`container` is the chat.** The enabler's `view` on it is checked like any other delivery, and
  "In this chat" and "Inside" filter as they do for `container.changed`.
- **Once per question.** The approval id is the delivery key, and a repeated id writes no new row.
- Outputs: `container`, `title` (the chat's), `question`, `tool`, `risk`.

A question without a chat fires nothing. It is already in the shell's dialog.

### The notification is read like a chat message

A `notify` step wired to the trigger's `container` with "Mark read when opened" is about the chat. The
shell's rule (ADR 0053) then does the rest. The notification is read when the chat is the tab in front
of a focused window, and a toast is not shown while it is.

One change to that rule. It read a notification when its container **or its parent** was on screen,
and a chat's parent is a folder. So the Chats folder in front read every question in it. **A parent
that is a folder (`directory`) no longer counts.** A folder lists its children by title, and seeing a
row is not reading it. A message is still read in its room and a mail in its folder, because neither
parent is a `directory`.

### A question that ends reads what it set off

When a question stops waiting (answered or withdrawn), the platform marks read the person's
unread notifications about that chat that arrived since it was asked. Not while another question of
theirs still waits in that chat. Read, not deleted: the history of what was asked is the person's to
clear.

A notification is not linked to the run that made it, so "about this chat, since the question" is as
close as the rows can say. A workflow that notifies about a chat for another reason is read too, at that
moment. That is accepted: the person has just dealt with that chat.

## Consequences

- **A shared chat can wait on one person.** One turn per chat (ADR 0009), and only the person whose turn
  it is can stop it. Before, ten minutes freed the chat. Now the others wait until that person answers
  or stops. Not built: letting somebody else stop it.
- A notification about a document is no longer read by having its folder in front. Its own tab, or a
  parent that is not a folder, still reads it.
- A notification written after the question was already answered (a quick yes inside the run's own
  delay) stays unread unless the chat is still in front.
- The half-scrolled question was the chat view following `turns` and nothing else. The question arrives
  on its own frame after the turn parks and grows the transcript without changing `turns`. The view
  now follows any change in the size of its content or viewport, while the reader is at the end.

## History

- 2026-12-18 — Chat questions no longer lapse; `agent.approvalRequested`; notifications about a chat
  are read when its question ends; a folder in front no longer reads what is in it.
