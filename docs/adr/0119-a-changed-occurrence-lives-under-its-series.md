# 0119 — A changed occurrence lives under its series

- **Status:** superseded by [0029](0029-an-invitation-goes-by-the-channel-and-a-series-is-one-container.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-05
- **Follows:** [0071](0071-an-appointment-repeats-and-answers-back.md) — the rule is stored verbatim
  and the views expand it, which is what made an occurrence a thing without a container
- **Follows:** [0118](0118-inheritance-does-not-break.md) — a grant reaches everything under the
  container it is attached to, which is what decides where an exception is filed
- **Follows:** [0080](0080-an-invitation-that-was-sent-can-be-taken-back.md) — `changedAt`, and who is owed a
  message when an appointment moves

## Context

Since ADR 0071 a repeating event is one container holding an `RRULE`, and its occurrences are
computed: `occurrencesIn` expands the rule for the window a view is drawing, and each occurrence is a
whole `EventFields` with its own start. Everything downstream — the grids, the lanes, the ordering,
the text projection — works on an occurrence exactly as it works on an event and never learned what a
rule is. An occurrence can be **skipped** (`EXDATE`), and that is the only thing it can be.

What it cannot be is _different_. "The standup is at 14:00 this Thursday, in the other room" has no
representation: editing the event edits every occurrence of it, and the only two answers the product
had were to move the whole series or to skip the one occurrence and make an unrelated appointment
beside it — which is what people actually did, and it leaves the meeting invited-to twice under two
identities.

iCalendar has had the answer since RFC 5545: a **second `VEVENT` with the same `UID` and a
`RECURRENCE-ID`** naming the occurrence it replaces. The property is how every other client on earth
represents this, and the two directions are not symmetric in cost:

- outbound, we could not write one — `writeIcs` emitted exactly one component;
- inbound, we could not read one — `parseIcs` ignored `RECURRENCE-ID` entirely, so a `CANCEL` for one
  occurrence of a series was applied to the **series**. An organizer calling off a single Thursday
  cancelled the whole standup here, and nothing on either end could tell.

## Decision

**A changed occurrence is a `calendar-event` container, filed under the series it belongs to, whose
`recurrenceId` is the original start of the occurrence it replaces.**

### Where it lives is a sharing decision, not a filing one

The obvious place is beside its siblings, under `calendar / year / month`, where its date says it
belongs. That is wrong, and the reason is ADR 0118: a grant reaches everything under the container it
is attached to. Sharing one repeating meeting is a grant on **that container** — so an exception filed
as a sibling is outside it. The recipient would be shown the series expanded by its rule, with the
moved occurrence still at its old time and no way to learn otherwise, while the owner looking at the
same meeting sees it correctly. That is precisely the "where a thing is and who can see it disagree"
failure ADR 0118 removed `inherit_acl` to prevent, reintroduced by a filing convention.

Under the series, every property that matters follows from the tree the product already has: one
grant covers the meeting and all of its exceptions, a delete cascades to them, a move carries them,
ownership of what a collaborator creates is the series owner's, and the sidebar shows them where they
belong. `contains` and `creatableIn` on `calendar-event` both name `calendar-event` — the platform
checks both ends — and `refile` and the `calendar.organise` action are taught to leave them alone,
because filing one by month is the same mistake with a friendlier face.

### The occurrence is subtracted by the exception's existence, never by an `EXDATE`

`occurrencesIn` takes an `except` list — the `RECURRENCE-ID`s of the exceptions the caller holds —
beside the `exdates` it already had. The two are deliberately different things:

- an `EXDATE` says **the meeting does not happen** that day;
- an exception says **it happens differently**.

Writing one as the other is not a shortcut, it is a lie that other clients believe: a series carrying
both an `EXDATE` and an override for one date has that occurrence removed, and the replacement is a
component for an occurrence that no longer exists. The one place both are written together is "skip
this one" **on** an exception, where the occurrence genuinely stops happening and the replacement must
go with it.

Matching is loose in the same way `EXDATE` matching already was — to the minute — because other
clients write `RECURRENCE-ID` in whatever form they wrote `DTSTART`, and a zoned one from Outlook and
our own UTC instant differ in the seconds field. Ordering, where a split has to decide which side of a
seam a stamp falls, is by _moment_ rather than by text; they are different questions and are two
functions.

### "This and all following" is a split, not a flag

The second gesture stops the series before the occurrence and starts a new one at it. `splitPlan` is
the arithmetic, and three parts of it are worth stating:

- **`COUNT` is divided, `UNTIL` is written.** A rule that counted keeps counting — the master gets the
  number of occurrences before the seam and the tail the rest — and a rule that did not gets an
  `UNTIL` one second before the seam, because `UNTIL` is inclusive and iCalendar's stamps have no
  milliseconds, so a millisecond before rounds back onto the occurrence and keeps it.
- **The tail is a new meeting and says so**: no `UID`, sequence 0, and its guests carried across with
  every record of what was sent to them cleared. Two series under one `UID` is the second superseding
  the first in every calendar that receives them — the whole meeting replaced by half of it.
- **The exceptions after the seam move under the tail** and keep their stamps. A `RECURRENCE-ID` is a
  moment, not a position in a series.

It is refused where it is not a split: at the first occurrence (that is an edit of the whole series)
and on a rule we could not expand (we do not edit a rule we are only keeping verbatim). It is offered
only for a meeting **we** organise, because a fork of somebody else's series is a local invention
their next update overwrites.

### What arrives, and what goes out

- `parseIcs` reads `RECURRENCE-ID`, in every form — an instant, a `VALUE=DATE` for an all-day series,
  and one zoned with `TZID`, resolved through the same reader as `DTSTART` so that it names the same
  instant our own expansion produced.
- A `REPLY` or `CANCEL` carrying one is applied to **the occurrence it names**, and the exception is
  created if we do not have one — that is how "the organizer has cancelled the 12th" arrives with
  nothing of ours to hang it on. Bounded by requiring that the series' own rule produce that
  occurrence: a stamp the rule never generates is a message about a meeting that does not exist, and
  it is refused rather than minted.
- `writeIcs` emits `RECURRENCE-ID` from the fields, so an invitation, an update and a cancellation for
  one occurrence are the existing senders with nothing added, and it takes `overrides` so a series can
  go out as one calendar with its exceptions in it. **That is what makes an export true**: a weekly
  meeting with one occurrence moved, written as its rule alone, tells the reader's calendar the
  meeting is on the Thursday on a day everybody involved knows it is on the Friday, and the file is
  well-formed, so nothing at either end can detect it. An event embedded in a mail is delivered
  through exactly this path (ADR 0114).
- **An invitation to a series carries them too, and for the same reason.** `writeIcs` has exactly two
  production callers — `toExportBytes` (the export contract, ADR 0114) and `invitationFor`/`replyFor`
  (the invitation senders) — and a series going out of either without its exceptions describes a
  meeting at a time everybody involved knows it is not at. `exceptionsOf` is the one reader both use;
  the senders skip it for a `CANCEL` because that is a request saved, and `writeIcs` itself drops
  overrides for a `CANCEL` or a `REPLY` because that is what those messages mean. The rule lives in
  the writer: a caller may hand them in regardless, and the method decides.
- An exception **exported alone** is exported as an appointment — its own id for a `UID`, no
  `RECURRENCE-ID`. An export is `PUBLISH`, "here is an appointment", and a component claiming to
  replace an occurrence of a series the reader was never sent is a fragment whose treatment ranges
  from ignored to filed at the original time.
- `RANGE=THISANDFUTURE` is read, logged and **not obeyed**: obeying it means splitting a series we do
  not own, which needs a `UID` the organizer has never heard of. The occurrence itself is applied.

## Consequences

- **One request per repeating series when a calendar is read.** `loadEntries` lists the children of
  each entry that has a rule, in parallel, and nothing else. Bounded by how many series a calendar has
  rather than by how many appointments; a series with no exceptions costs one empty page. That is the
  price of filing them under the series, and it buys the sharing property above.
- **An exception is a container**, so it is indexed, searchable, revealable and shareable on its own,
  and its text projection says which occurrence it replaces — without that line it is word for word an
  ordinary appointment with the same title, and the index holds two rows nobody can tell apart.
- **Its guest list is its own.** The people invited to the series come across; what was sent to them
  does not, so the event screen offers to invite them and the update bar (ADR 0080) behaves exactly as
  it does for any other event. Somebody added to the series afterwards is not added to an exception
  that already exists — the same rule as every other client, and the alternative is a write to a
  container nobody edited.
- **A later edit to the series does not reach an exception.** This is what Outlook and Google do, and
  the alternative silently discards a change somebody made deliberately.
- **The title stays the series' title.** It is the meeting's name, it is what goes out in `SUMMARY`,
  and the exception's own view says what it is with the date above it. The cost is that the sidebar
  shows a row inside a row with the same name, which is honest — the exception _is_ that meeting.
- **Two bugs came out with it, both older than this change**: `calendar.organise` filed every loose
  event under its month, repeating ones included, which is the one gesture in the product that could
  make a standup vanish from every month after the one it began in (ADR 0071 files a series loose on
  purpose); and `calendar.createEvent` filed the same way, so a weekly meeting arriving by mail was
  drawn in one month and looked like an import that had lost most of the series.
