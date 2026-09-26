# 0192 — A notification can be read by looking at what it is about

- **Status:** superseded by [0053](0053-a-notification-is-something-you-asked-for.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-17
- **Follows:** [ADR 0151](0151-a-notification-reaches-the-operating-system.md),
  [ADR 0167](0167-a-notification-comes-from-a-workflow-and-is-muted-per-workflow.md)

## Context

Two reports about notifications from a workflow that notifies on new RocketChat messages:

- **Every message stayed unread in the centre after it had been read in the chat.** Reading the room
  did nothing to the notification, so the badge counted messages the person had already seen. A
  calendar reminder must not behave the same way: having the calendar open is not the same as having
  been reminded.
- **The desktop app announced messages in the room the person was typing in.** The toast was
  suppressed only while the notification centre itself was open.

The shell could not answer "is this on screen" for a chat message. It knows which tab each pane has in
front, but a chat client is one tab for the whole server, and which room is open inside it is the
plugin's state. The notification is about the message, which is never a tab.

## Decision

1. **The notify step decides, per step.** Its configuration has `readWhenOpened`, a switch in the
   step's properties ("Mark read when opened"). The runner stores it on the notification, only when
   the step was given a container (`notification.read_when_opened`, migration `0006`). The DTO carries
   it as an optional field, so a server or copy that does not have it means no.
2. **On screen means the container, or its parent, is shown in a window in front.** "Shown" is the tab
   in front in every pane of the active workspace, plus what a view reports with the new optional
   `ctx.ui.showing(ids)`: the RocketChat client reports its selected room. The parent counts because
   a message is read in its room and a mail in its thread. "In front" is `visibilityState === "visible"`
   and `document.hasFocus()`, so a minimised app, a hidden tab or a window behind another application
   is not looking at anything.
3. **Read when opened** (`state/notification-attention.ts`): whenever the list, what is on screen or
   the window's focus changes, unread notifications with the flag whose subject is on screen are marked
   read.
4. **The desktop notification waits for a second while the window is in front**, then is not shown if
   its subject is on screen. This applies whether or not the step marks it read. A window that is not
   in front shows it at once.

## Consequences

- A chat notification disappears from the badge when its room is opened, and is never toasted while
  that room is in front of the person.
- A view that presents containers inside itself must call `showing` for this to work. Only the
  RocketChat client does today; the mail client does not, so a mail notification is recognised only
  when its thread or folder is a tab.
- Only a view in a tab is heard. An embed or an export calling `showing` does nothing.
- Every existing notification keeps the old behaviour, as does every notify step until the switch is
  turned on.
