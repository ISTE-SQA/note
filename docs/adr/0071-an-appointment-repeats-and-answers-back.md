# ADR 0071 — An appointment repeats, and answers back

- **Status:** superseded by [0029](0029-an-invitation-goes-by-the-channel-and-a-series-is-one-container.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-26
- **Follows:** [ADR 0021](0021-an-event-is-configuration-not-a-document.md) — an event is a container
  and its fields are its config; a series is still one container
- **Follows:** [ADR 0029](0029-contacts-are-a-question-every-plugin-answers.md) — an invitation goes
  out through whichever plugin owns the channel, and an answer comes back the same way
- **Related:** [ADR 0025](0025-an-unsent-message-is-a-container.md) — sending is a person's act, and
  a reply is a send

## Context

Three things the calendar could not do, and `PLAN.md` §13.2 carried all three:

**`RRULE` appeared nowhere.** A weekly meeting was one event, on one Thursday. Everything a calendar
is for — seeing next week, being asked what is on, an agenda in a document — stopped at the first
occurrence, and the only way to have a standup was to make forty of them.

**A zoned `DTSTART` was read as local time.** `ics.ts` said so at the top and gave a reason: doing
better "means shipping a zone database into a plugin bundle". That reason was wrong, and had been for
years — `Intl.DateTimeFormat` will format any instant in any IANA zone, and the offset at an instant
is the difference between what it says and the same fields read as UTC. Twenty lines, no database.

**Invitations were one-way.** `METHOD:REPLY` was unread, so an acceptance changed nothing here;
`ics.ts` wrote every attendee as `PARTSTAT=NEEDS-ACTION` and `model.ts` said outright that nobody
wrote the other values; and there was no way to answer an invitation that arrived, or to call off one
that had gone out. The user asked for "support for event acceptance, as well as cancelling and all
the other operations".

## Options

### Where a series lives

**One container per occurrence, written out ahead.** Rejected. It is a thousand containers for a
standup, it has no answer for "and forever", and moving the meeting to Wednesdays becomes a migration.

**One container, expanded at the door.** Chosen. `config.recurrence` holds the `RRULE` **verbatim**,
`config.exdates` holds what has been skipped, and `events.ts` expands a series into one entry per
occurrence _once_, when the entries for a window are read. Everything downstream — the lanes, the
placement, the ordering, `entriesOn`, the text projection — works on an entry that has a start and an
end, and none of it had to learn what a rule is.

**Verbatim** is the load-bearing word. `recurrence.ts` expands `FREQ`/`INTERVAL`/`BYDAY` (with
ordinals)/`BYMONTHDAY`/`BYMONTH`/`COUNT`/`UNTIL`, and keeps every part it does not understand —
`BYSETPOS`, `BYWEEKNO` — so that opening an invitation from somebody's Outlook and closing it again
does not quietly turn "the last working day of the month" into "every working day". The editor says
so too: a rule it cannot express is shown as the sentence it means, with the controls disabled.

**Where in the tree.** Entries are filed under `year / month` and a view reads only the months it is
showing (ADR 0021), so a weekly meeting filed under the month it began in would vanish from every
month after that. A repeating event is therefore filed **loose in the calendar**, which is read
whatever the window says — an event that repeats is not an event in March.

### An occurrence is not a series

The bug this ADR nearly shipped, kept here because it is the shape of the whole design: making
`occursOn` recurrence-aware is right for an _unexpanded_ series, and an occurrence produced by
expansion inherited `recurrence` from the event it came from — so it was a series in its own right,
seeded at its own start, and said yes for every later week. The month grid drew one chip on the first
Thursday, two on the second, three on the third. Every unit test passed. It took four seconds in a
browser, which is the rule this repository already has written down.

So: `occurrenceOf` drops the rule. An occurrence happens once. That is what it is.

### Reading a zoned time

`zonedToInstant` guesses the wall clock is UTC, asks `Intl` what the zone's offset was at that
moment, subtracts it, and asks once more — because subtracting an hour can cross a daylight-saving
boundary and change the answer. Two lookups, exact everywhere except inside the hour that does not
exist, where it lands on the hour that does. A zone the runtime does not know (`W. Europe Standard
Time`, which Outlook still emits) falls back to local: the old behaviour, kept for the one case it was
always right for. A `VTIMEZONE` block is ignored — it is a zone definition carried in case the reader
has none, and this reader has a better one.

### Which way an invitation flows

**Outbound**, the event gains three things it always needed: `METHOD` (`REQUEST`, `REPLY`, `CANCEL`),
`SEQUENCE` — the number every other client uses to tell an update from a duplicate — and a real
`PARTSTAT` per attendee, so a re-send after a change carries the guest list as it now stands instead
of resetting everybody to "no answer".

**The `UID` is theirs, not ours.** `writeIcs` used the event's container id, which is right for a
meeting this instance called and wrong for every answer to one it did not: a reply is matched to the
meeting it is about by `UID` alone. So an event made from an invitation stores the incoming `UID` and
quotes it.

**Inbound** is a new capability, `calendar.applyResponse`, and the question was whether mail should
_offer_ to record a reply or simply record it. §7.6's rule is that the invitation bar offers rather
than acts — but that rule is about a **guess**: a newsletter with a date in it is not an appointment.
A `METHOD:REPLY` naming an event this instance already has is not a guess; it is an attendee saying
whether they are coming, to a question we asked. A button there would mean a guest list that is right
only for the replies somebody remembered to click. So mail applies it on render, and draws what was
recorded. The permission check is the lookup: the `UID` is a container id, `containers.get` is the
platform's one ACL guard, and an event the reader may not edit records nothing.

## Decision

1. `EventFields` gains `recurrence`, `exdates`, `uid`, `organizer`, `myPartstat`, `status` and
   `sequence`; `Invitee` gains `partstat` and `answeredAt`.
2. `recurrence.ts` parses, writes, describes and expands `RRULE`; `occurrencesIn` turns a series into
   occurrences and `occurrenceOf` strips the rule from each.
3. A repeating event is filed loose in its calendar, by `refile` and by the view alike.
4. `parseIcs` reads `METHOD`, `UID`, `SEQUENCE`, `STATUS`, `RRULE`, `EXDATE`, `ORGANIZER`,
   `ATTENDEE;PARTSTAT` and `TZID`; `writeIcs` writes all of them.
5. The event screen gains a repeat control, Yes/Maybe/No for an invitation somebody else sent, and
   "Cancel this event" for one of ours. The chip menu of an occurrence offers "Skip this one"
   (`EXDATE`) and says out loud that the other items are about the series.
6. `contacts.sendInvitation` carries a `method`, and the mail provider puts it on the
   `text/calendar` part (RFC 6047) and in the subject.
7. `calendar.applyResponse` (🔵 `write`) records a `REPLY` or a `CANCEL` onto the event its `UID`
   names, idempotently; mail calls it when a message is rendered.

## Consequences

- A weekly meeting is one container and appears on every Thursday of every month a view shows —
  measured in a browser: five chips on five Thursdays, one lane each.
- An invitation from another zone lands at the right time of day. An invitation from a client this
  expansion does not fully understand round-trips unchanged.
- Somebody who is invited can answer, and the organizer is told; somebody who organises can cancel,
  and everybody who was actually invited is told. What was **not** built: an occurrence cannot be
  edited on its own (`RECURRENCE-ID`), only skipped — the series is what the editor edits, and a
  per-occurrence override is a second container shape that nothing else in the tree has yet.
- An event whose series is cancelled keeps its container, marked, rather than being deleted: a
  cancelled meeting is a thing that was in your week, and the record is what makes the empty
  afternoon legible.
- **A repaired sliver.** Looking at the event screen for this turned up the time fields drawn 28 px
  wide, which the comment above them had predicted in as many words — the wrapper carrying their
  minimum width was lost when eight hand-rolled popups became one component (`d3c2ff8`), and the
  comment explaining it survived. Restored here because it was on screen.
