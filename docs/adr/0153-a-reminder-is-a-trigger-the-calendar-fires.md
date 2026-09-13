# 0153 — A reminder is a trigger the calendar fires

- **Status:** accepted
- **Date:** 2026-09-13
- **Follows:** [ADR 0037](0037-a-workflow-is-a-graph-over-the-same-operations.md) — a workflow is a graph
  over the same operations; [ADR 0053](0053-a-notification-is-something-you-asked-for.md) — a
  notification is something you asked for; [ADR 0036](0036-a-containers-text-is-its-plugins-answer.md) —
  the calendar's service reads its own config

## Context

Three requests arrived together, and they are one feature: importing `.ics` files into a calendar,
marking an event `low`, `medium` or `high` priority, and a workflow that says "for a high-priority
event, remind me a day before". The last is the one with an architectural question in it, because
nothing in the product could start a workflow _relative to a date stored in a container_. `schedule`
fires on the clock, `container.changed` fires on an edit, and neither knows that a `calendar-event`
has a start.

## Options

**A platform trigger, computed in the workflow tick.** The tick already fires schedules, and it could
read `calendar-event` rows and their `config.start`. Rejected: the platform would have to know what an
event's configuration means, and a _repeating_ event's occurrences are `recurrence.ts`'s business — a
plugin file the server may not import. A reminder that ignored recurrence would remind about the first
standup and never the second.

**The calendar service fires a trigger at each event's start, and the platform subtracts the lead
time.** Rejected: a trigger is delivered when it happens, and "a day before" happens a day before —
the platform would need a queue of future deliveries per subscription, which is a scheduler for one
trigger.

**The calendar service fires once per lead time from a fixed list, and the platform matches the choice
exactly.** Taken.

## Decision

1. **`calendar.eventUpcoming` is a plugin trigger** ("Before an event"), declared in the calendar
   manifest. Its configuration is `before` — one of nine lead times, from "when it starts" to "1 week
   before" (`src/lib/upcoming.ts`) — and the platform's own `parentId`, which narrows it to one
   calendar. It fires with the event's title, `when`, start, end, location, `priority` and `before`.

2. **The service polls.** Once a minute `service/reminders.ts` reads every event of its type
   (`GET /api/containers/by-type`) and asks `remindersBetween` which reminders fell due since the last
   pass, expanding series and skipping the occurrences an exception replaces with the same model code
   the views use. Each reminder is delivered to the event's **owner** with the dedupe key
   `event:occurrence:lead`. No per-event timers, no second copy of the calendar in memory, nothing to
   rebuild after a restart. The cost is one keyset page per 200 events a minute, which is fine for an
   instance of people and worth revisiting for one of thousands.

   It does not catch up beyond fifty minutes — under the platform's one-hour dedupe window, so a
   restart can never send a reminder twice, and a reminder for a meeting already over is noise.

3. **An `enum` in a trigger's `configSchema` is matched exactly, and its `default` applies to a node
   that was never given a value** (`payloadMatches`). Every string filter before this was a phrase —
   "Subject contains" — and substring matching would make `1h` match `12h`; worse, a node left at its
   default would have matched all nine lead times. This is a platform rule and not a calendar special
   case, because a choice out of a list means the same thing for any trigger.

4. **Priority is a field, not a filter on the trigger.** It is on the trigger's output, and a new
   picker row — **"Filter by priority"**, a `branch` with `preset: "priority"` — decides on it with a
   menu ("High only", "Medium or high", …) that writes the condition. The same trigger node can then
   feed a graph that treats high and low differently, and the filter is an ordinary branch the runner
   already understands: its `Yes` wire into a notify node's `After` is what makes the notification
   conditional.

5. **Priority is stored as a word and mapped to iCalendar's `PRIORITY` on the way through**, using
   RFC 5545's own bands (1–4 high, 5 medium, 6–9 low; written as 1, 5, 9). Setting it does **not**
   stamp `changedAt`: how much a meeting matters to me is not something its guests hold an old copy of.

6. **Import is repeatable.** `lib/import.ts` plans before it writes: an event is matched by `UID` (or by
   a `UID` that is one of our container ids, which is what our exports carry), an older `SEQUENCE` is
   ignored, and an update overwrites the appointment but keeps the notes page, the guest list and a
   priority the file does not mention. Series come in loose in the calendar, exceptions under their
   series, everything else under its month.

## Consequences

- A workflow that reminds about an event shared _with_ you does not fire — the owner's graphs hear
  about the owner's events, exactly as with `container.changed`.
- The trigger depends on the calendar service running with its token. Without it, nothing fires and
  nothing says so; the service's projection has the same dependency and the same silence.
- Lead times are a list. A tenth one is an entry in `leadTimes` and nothing else; a free-form offset
  would need the platform to schedule deliveries, which is the option turned down above.
