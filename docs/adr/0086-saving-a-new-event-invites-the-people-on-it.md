# ADR 0086 — Saving a new event invites the people on it

- **Status:** superseded by [0029](0029-an-invitation-goes-by-the-channel-and-a-series-is-one-container.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-28
- **Follows:** [ADR 0080](0080-an-invitation-that-was-sent-can-be-taken-back.md) — which settled
  "notice on change, send on a click" and left the click in exactly one place

## Context

Reported on 2026-08-28:

> when I manually create an event with invitations, this should be directly sent, I do not want to
> need to open the page and click on a button there

The quick-create popup already asks who is coming — §7.9 put the guest list there deliberately,
because a meeting is made _because of_ the people in it and deciding who is coming is not an
afterthought to be done in a second screen once the appointment has been filed. But the popup only
**wrote** the list. Save filed an event with two people on it and no invitation to either, and the
only way to send was to open the event and find `Send 1 invitation — 1 mail` under the guest list.

That is a step with nothing in it. The person had already named the guests, in the card that made the
meeting, and the product's answer was to file their intent and wait to be asked again.

**Why it was built that way.** `Invitees` documented the reason as "the event does not exist yet, so
there is nothing for an invitation to be _about_ — no `UID` for the iCalendar, nothing for a reply to
come back to". That is true of the moment the popup is open and irrelevant one line later: after
`containers.create` returns there **is** an id, and `invitationFor` already takes a `containerId` for
precisely this case — the cancellation path passes it, because the grid's context is the calendar and
not the event.

**What must not change.** ADR 0080's constraint is real and is not about buttons; it is about timers.
The event _editor_ has no save button — it writes as you type on a 400 ms debounce (§4.3) — so a send
driven by "the event changed" is a send driven by a timer, and half a typed title would go out to
everybody. The capability that delivers is `humanOnly` in both providers' manifests besides: the agent
may put a meeting in a calendar and write down who should be at it, and it may not tell them
(§8, D14). So the rule stays **send on a click**. What this ADR changes is that there is now more than
one click it can be.

## Decision

1. **Save in the quick-create popup sends.** `CalendarView.create` writes the container and then, when
   the draft carries anybody, sends the first invitation to each of them. Sending is **after** the
   create and never instead of it, in its own `try`: the appointment is the thing that must survive,
   and a mail server that is down must not cost somebody the entry they just made.
2. **The button says so before it is pressed** — `Save & invite 2`, not `Save`. A calendar that mails
   people from a button labelled with the safest word in the language is the one thing it must never
   do to its owner. This is Outlook's behaviour and Outlook's reason: it asks on save.
3. **The popup gains no send button of its own.** Two ways out of one card, where the innocuous-looking
   one is the one that leaves the building, is worse than either. `canSend` stays `false` there, for a
   new reason: Save _is_ the send.
4. **`sendPending` is the one sender**, the front half of RFC 5546 to `tellInvitees`'s back half. It
   was `EventView`'s private loop; it now has two callers and so it is in `lib/invitations.ts` with
   them. Same discipline as `tellInvitees`: sequential, persisted after every person, `sentAt` written
   as it goes — so a channel that dies halfway leaves a list saying exactly who was reached, and
   pressing the event's own send button afterwards retries precisely the ones that failed.
5. **A failed send is a toast over an event that exists**, naming the event as the place to look. Not
   a rollback: the meeting is real, some people know about it, and undoing that is a bigger lie than
   the one it would be hiding.

## Consequences

- Creating an event with guests is one gesture. Creating one without guests is unchanged — no invitee,
  no send, and the button still reads `Save`.
- The event screen's send button keeps its job and gains a second one: it is now the **retry**, for the
  rows a save-time send could not reach.
- `EventView.patchInvitee` is gone, folded into `sendPending`. It and `tellInvitees` had three copies
  of the same "write the outcome onto one row, and _delete_ `error` rather than setting it undefined"
  rule between them; there are two now, and the second is `tellInvitees`'s, which is a different
  message about a different set of people.
- The agent is unaffected. It never reached either button, and `contacts.sendInvitation` is still
  `humanOnly` in both providers.
