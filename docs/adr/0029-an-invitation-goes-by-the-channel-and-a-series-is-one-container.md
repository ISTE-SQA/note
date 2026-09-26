# 0029 — An invitation goes out by the channel that knows the person, and a series is one container with its exceptions under it

- **Status:** accepted
- **Date:** 2026-08-16
- **Revised:** 2026-09-05
- **Absorbs:** 0071, 0080, 0086, 0119
- **Related:** [0021](0021-a-records-fields-are-configuration-and-its-prose-is-a-page.md), [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md), [0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md), [0153](0153-a-reminder-is-a-trigger-the-calendar-fires.md), [0025](0025-an-unsent-message-is-a-container.md)

## Context

An appointment nobody else knows about is a note to yourself. The calendar knows what an appointment is;
it does not know SMTP or RocketChat's REST API, and teaching it would put a second mail client in the
repository. The systems that do know people — mail and RocketChat — are already mirrored, and the truth
about who somebody is lives there. A platform contacts table would need a merge policy
(is `anna@example.org` the same human as `@anna`?), an ownership story and a migration per new fact, and
would be stale by construction.

Two constraints shape everything that sends:

- **The agent must never send** (§8, D14). Every capability is a door the agent may one day walk through.
- **The event editor has no save button** — it writes as you type, on a 400 ms debounce (§4.3) — so a
  send triggered by "the event changed" is a send triggered by a timer, and half a typed title would go
  out to everybody. Outlook does not send silently either; it asks on save.

A calendar also has to speak iCalendar as every other client does: a weekly meeting is one `RRULE`, a
reply is matched by `UID`, an update by `SEQUENCE`, and a single moved Thursday is a second `VEVENT`
with a `RECURRENCE-ID`.

## Decision

### 1. Contacts are a question every plugin answers

**`contacts.search` is provided by any plugin that knows people** — RocketChat from its mirrored
`rocketchat-user` containers, mail from the `From`, `To` and `Cc` of what is mirrored under the named
account (cached five minutes, capped at 30,000 messages per account, `mail/service/contacts.ts`). The
platform asks all of them (`CapabilityRegistry.all(name)`); the caller merges by channel and address. The
platform never claims two providers mean the same human.

**A provider only offers channels it can deliver.** The chat plugin knows everybody's mail address and
must not return it: an address offered by something that cannot post to it fails at the last step.

**An invitee is a channel and an address** on the event's `config` ([0021](0021-a-records-fields-are-configuration-and-its-prose-is-a-page.md)), not a reference to
a person container, with `partstat` and `answeredAt` per row. Picked from chat, found in a mailbox or
typed into the box, it is the same kind of row.

### 2. The channel delivers

**Delivery is `contacts.sendInvitation`, answered by the plugin that owns the channel.** The calendar
writes the invitation as iCalendar (RFC 5545/5546) and as words and hands both over with a `method`.
Mail sends iMIP (RFC 6047), with the method on the `text/calendar` part and in the subject, so Outlook,
Thunderbird, Gmail and Apple Mail draw buttons. Chat posts the words. **The provider that took a row is
remembered on it**, so an update goes back the way the invitation went, and a mail account installed
later does not take over.

**Sending capabilities are `humanOnly`** in the mail and RocketChat manifests, which `resolveRisk`
(`packages/protocol/src/risk.ts`) turns into risk class `never` ([0035](0035-what-the-agent-may-do-and-where-it-is-asked.md)): the agent may put a
meeting in a calendar and write down who should be there, and may not tell them.

**The button says what is about to leave**: "Send 3 invitations — 1 mail, 2 messages".

### 3. Send on a click: two clicks

- **Save in the quick-create popup sends** (`QuickCreate.vue`, `CalendarView.create`). It reads
  `Save & invite 2`, never plain `Save`, when anybody is on the draft. The send runs **after** the create
  and in its own `try`: the appointment must survive a mail server that is down. A failed send is a toast
  over an event that exists, not a rollback. The popup has no separate send button — two ways out of one
  card, where the innocuous one leaves the building, is worse than either.
- **The event screen's send button** sends to rows not yet sent, and is also the retry.
- **`sendPending`** (`src/lib/invitations.ts`) is the one sender for both: sequential, persisting
  `sentAt` or `error` after every person, so a channel that dies halfway leaves a list saying exactly who
  was reached.

### 4. Notice on change, send on a click

- **`changedAt`** stamps when the appointment moved in a way guests must hear about — when, where,
  title, repeat rule. Not the notes, not a guest added, not an answer arriving, not the send itself.
- **The event screen shows a bar** when anybody holds an out-of-date invitation (`needsResending`),
  with **Send update**. The change is already saved; declining leaves a correct event and a standing
  offer.
- **`tellInvitees`** is the back half of RFC 5546: an **update** is `METHOD:REQUEST` at a higher
  `SEQUENCE` under the same `UID`; a **cancellation** is `METHOD:CANCEL`. It goes only to people who
  were actually sent something, on their original channel, and persists after the sequence bump and
  after every person.
- **The grid's chip menu says "Cancel the event" instead of "Delete"** for an event somebody was sent.
  A cancelled event keeps its container, marked `status: CANCELLED` — a cancelled meeting was in your
  week — and "Not cancelled" takes the mark back, leaving the update bar to offer telling the guests.
  An event nobody was sent still just deletes: the line is "has anybody been sent this", not "does it
  have a guest list".
- **"Move to today"** on the grid offers to tell them; the event's own action stamps `changedAt` and
  offers nothing, because the agent may run it and what it leaves behind is the offer.
- `invitationFor` takes the event's container explicitly: the grid's context is the calendar, and a
  cancellation under the calendar's id names a meeting nobody has heard of.

### 5. Answers come back

- **An event made from an invitation stores the incoming `UID`** and quotes it; a reply is matched to its
  meeting by `UID` alone. `ORGANIZER`, `myPartstat`, `status` and `sequence` are fields too.
- Somebody invited can answer Yes/Maybe/No (`replyFor`).
- **`calendar.applyResponse`** (`write`) records a `REPLY` or `CANCEL` onto the event its `UID` names,
  idempotently. **Mail applies it on render**, not behind a button: the invitation bar offers rather than
  acts on a _guess_, and a `REPLY` naming an event we have is not a guess. The permission check is the
  lookup — an event the reader may not edit records nothing. `readInvitees` reads `partstat` and
  `answeredAt` back.

### 6. A series is one container, expanded at the door

- `config.recurrence` holds the **`RRULE` verbatim**; `config.exdates` what was skipped. `recurrence.ts`
  expands `FREQ`/`INTERVAL`/`BYDAY` (with ordinals)/`BYMONTHDAY`/`BYMONTH`/`COUNT`/`UNTIL` and **keeps
  every part it does not understand** (`BYSETPOS`, `BYWEEKNO`), so an Outlook invitation round-trips
  without "last working day" becoming "every working day". The editor shows a rule it cannot express as a
  sentence with the controls disabled.
- `occurrencesIn` expands a series once, for the window a view reads. **`occurrenceOf` strips the rule
  from each occurrence**: an occurrence that inherits `recurrence` is a series in its own right, and the
  month grid drew one chip on the first Thursday, two on the second, three on the third — with every unit
  test passing.
- **A repeating event is filed loose in its calendar**, not under `year / month`, which a view reads only
  for the months it shows. `refile`, `calendar.organise` and `calendar.createEvent` all leave a series
  loose.
- **A zoned `DTSTART` is resolved with `Intl`** (`zonedToInstant`): guess UTC, ask the zone's offset,
  subtract, ask once more across a DST boundary. No zone database. A zone the runtime does not know
  (`W. Europe Standard Time`) falls back to local; `VTIMEZONE` is ignored.

### 7. A changed occurrence lives under its series

**A changed occurrence is a `calendar-event` container filed under its series, whose `recurrenceId` is
the original start of the occurrence it replaces.** Filed under the series, not beside it by month,
because **a grant reaches everything under the container it is on** ([0112](0112-only-the-owner-shares-and-a-grant-confers-exactly-its-level.md)): an exception
filed as a sibling would be outside a share of the meeting, and the recipient would see the old time.
Under the series, one grant covers the meeting and its exceptions, a delete cascades, a move carries
them. `calendar-event` names itself in both `contains` and `creatableIn`.

- **An exception subtracts its occurrence by existing, never by an `EXDATE`.** `occurrencesIn` takes an
  `except` list beside `exdates`. An `EXDATE` says the meeting does not happen; an exception says it
  happens differently. Writing one as the other is a lie other clients believe. Both are written only for
  "skip this one" on an exception.
- Matching is **to the minute**, as for `EXDATE`, because other clients write `RECURRENCE-ID` in
  whatever form they wrote `DTSTART`. Ordering at a split is by moment — a different function.
- **"This and all following" is a split** (`splitPlan` in `src/lib/series.ts`): `COUNT` is divided;
  otherwise the master gets an `UNTIL` one second before the seam (`UNTIL` is inclusive and stamps have
  no milliseconds). **The tail is a new meeting**: no `UID`, sequence 0, guests carried across with every
  record of what was sent cleared — two series under one `UID` is the second replacing the first
  everywhere. Exceptions after the seam move under the tail and keep their stamps. Refused at the first
  occurrence and on a rule we cannot expand; offered only for a meeting **we** organise.
- **Inbound:** `parseIcs` reads `RECURRENCE-ID` as an instant, a `VALUE=DATE` and zoned with `TZID`.
  A `REPLY` or `CANCEL` carrying one applies to that occurrence, creating the exception if needed — but
  only if the series' own rule produces that occurrence. `RANGE=THISANDFUTURE` is read, logged and **not
  obeyed**: obeying means splitting a series we do not own.
- **Outbound:** `writeIcs` emits `RECURRENCE-ID`, and takes `overrides` so a series goes out with its
  exceptions. `exceptionsFrom` (`lib/export.ts`) is the one reader for every production caller — the
  export, from the page and from the service ([0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md)), and the invitation senders through
  `exceptionsOf` — because a series written as its rule
  alone tells every reader the meeting is on the Thursday everybody knows is the Friday, in a well-formed
  file. `writeIcs` drops overrides for `CANCEL` and `REPLY`. An exception **exported alone** is a plain
  appointment with its own id as `UID` and no `RECURRENCE-ID`.

## Consequences

- The platform gained `CapabilityRegistry.all` and the `humanOnly` manifest field; no contacts table.
  Two plugins provide one capability name; registration is per plugin, not per type.
- Creating an event with guests is one gesture. Moving one that has gone out raises a bar; one click
  updates each guest on their original channel at a sequence their client believes.
- **One request per repeating series when a calendar is read**: `loadEntries` lists the children of each
  series in parallel. Bounded by series, not appointments; it buys the sharing property.
- **An exception is a container**, so it is indexed, shareable and revealable; its projection says which
  occurrence it replaces, or the index holds two rows nobody can tell apart. Its title stays the series'
  title, so the sidebar shows a row inside a row with the same name — honestly.
- **Its guest list is its own**: the series' guests come across without their sent state, and somebody
  added to the series later is not added to an existing exception. **A later edit to the series does not
  reach an exception** — as in Outlook and Google.
- A weekly meeting arriving by mail is filed loose, not by month; filing a series by month made it vanish
  from every later month.

## History

- 2026-08-16 — `contacts.search` answered by every plugin; invitations delivered by the channel's
  plugin; sending capabilities `humanOnly`; no `PARTSTAT` yet (was ADR 0029).
- 2026-08-26 — `RRULE` kept verbatim and expanded per window; series filed loose; zoned times via `Intl`;
  `METHOD`, `SEQUENCE`, `PARTSTAT`, incoming `UID`; replies and cancellations applied on render by
  `calendar.applyResponse` (was ADR 0071).
- 2026-08-27 — `changedAt`, the Send update bar and `tellInvitees`; "Cancel the event" replaces Delete;
  answers read back (was ADR 0080).
- 2026-08-28 — Save in quick-create sends as `Save & invite N`; `sendPending` the one sender (was ADR
  0086).
- 2026-09-05 — Changed occurrences as `RECURRENCE-ID` containers under the series; "this and all
  following" as a split; exceptions carried in exports and invitations (was ADR 0119).
