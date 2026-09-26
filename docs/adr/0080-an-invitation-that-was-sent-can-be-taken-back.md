# ADR 0080 — An invitation that has been sent can be moved, and taken back

- **Status:** superseded by [0029](0029-an-invitation-goes-by-the-channel-and-a-series-is-one-container.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-27
- **Follows:** [ADR 0071](0071-an-appointment-repeats-and-answers-back.md) — which built every piece
  this needs (`METHOD`, `SEQUENCE`, `PARTSTAT`, a cancellation) and wired up only the first half

## Context

Reported on 2026-08-27:

> also for the calendar, I miss support to cancel events and stuff, this stuff (cancel, change time,
> etc.) should have automatic integration with the ways the invites were sent out originally like
> other clients like Outlook handle this

The channel half of that was already true. `sendInvitation` remembers which plugin delivered to each
person and prefers it on the next send, so an update to a colleague invited over chat goes back over
chat and a guest found in a mailbox is mailed from that mailbox. What was missing was everything that
would ever _cause_ a second send.

**An event could be moved and nobody would be told.** ADR 0071 added `SEQUENCE` and said in as many
words that it existed so "a re-send after a change carries the guest list as it now stands" — and then
no re-send was ever built. `needsResending` was written, documented and exported for exactly this, and
**nothing in the repository called it**, tests included. Changing the time of a meeting five people
had accepted left five people with the old time, silently, for ever. That is worse than not having
invitations at all: the calendar had told them something and then quietly stopped being true.

**Deleting a meeting from the grid told nobody.** "Cancel this event" existed, but only at the bottom
of the event screen, and only when the guest list was non-empty. The chip's context menu offered
**Delete**, which removed the container and left every invitation standing. One gesture, no warning,
and the only place a calendar can lie to other people's calendars.

**Replies were being thrown away on read.** `calendar.applyResponse` writes `partstat` and
`answeredAt` onto the invitee it names — and `readInvitees` never read either of them back out. So an
answer survived exactly until the next time the event was opened, the guest list said "no answer" for
everybody however many people had replied, and the re-send ADR 0071 designed would have carried that
emptiness back out to all of them. This was invisible because the two halves are in different files
and each is correct on its own.

**Why it cannot simply send.** The event editor has no save button — it writes as you type, on a
400 ms debounce (§4.3) — so a send triggered by "the event changed" is a send triggered by a timer,
and half a typed title would go out to everybody. The capability that delivers is `humanOnly` in both
providers' manifests besides: the agent may put a meeting in a calendar and write down who should be
at it, and it may not tell them (§8, D14). Outlook does not send silently either; it asks on save.
So the shape is not "send on change", it is **notice on change, send on a click**.

## Decision

1. `EventFields` gains `changedAt`: when the appointment last moved in a way the guests would need to
   be told about — the when, the where, the title, the repeat rule. Deliberately not the notes, not a
   guest added, not an answer arriving, not the send itself; all of those write the event without
   changing the appointment, and each would otherwise raise the offer over a change nobody made.
2. `tellInvitees` is the back half of RFC 5546, one function for both messages, because they are one
   message with one word different: an **update** is `METHOD:REQUEST` at a higher `SEQUENCE` under the
   same `UID`, and a **cancellation** is `METHOD:CANCEL`. It goes only to people who were actually
   sent something, on the channel they were sent it, and persists after the sequence bump and after
   every person — so a server that is down halfway leaves a list saying exactly who was reached.
3. The event screen shows a bar when anybody holds an out-of-date invitation, with **Send update**.
   The change is already saved when it appears; declining leaves a correct event and a standing offer.
4. The grid's chip menu says **Cancel the event** instead of **Delete** for an event people were told
   about, and **Move to today** — the one gesture out there that moves a meeting — offers to tell them.
   The event's own "Move to today" action stamps `changedAt` and offers nothing, because the agent may
   run it: it may move the meeting, and what it leaves behind is the offer, waiting for a person.
5. `invitationFor` takes the event's container explicitly. The event screen's context _is_ the event
   and the default was right; the grid's context is the calendar, and a cancellation sent under the
   calendar's id names a meeting nobody has ever heard of.
6. `readInvitees` reads `partstat` and `answeredAt` back.

## Consequences

- Moving a meeting that has gone out raises a bar naming how many people hold the old version; one
  click sends each of them an update on their original channel, at a sequence their client will
  believe. Measured in a browser: the bar, the menu that says "Cancel the event" rather than "Delete",
  and the offer after "Move to today".
- An event nobody was told about still just deletes. The distinction the menu draws is "has anybody
  been sent this", not "does it have a guest list" — somebody added and never invited has nothing to
  be corrected about, and mailing them about a meeting they have never heard of is the sort of thing
  that makes people distrust a calendar.
- A guest list now says "Accepted on Tuesday" and goes on saying it. That is not a new feature; it is
  ADR 0071's feature, which had never once survived a page reload.
- **What was not built:** a single occurrence of a repeating series still cannot be moved or cancelled
  on its own, only skipped — `RECURRENCE-ID` needs a second container shape, and ADR 0071 declined it
  for the same reason. An update to a series is an update to all of it.
