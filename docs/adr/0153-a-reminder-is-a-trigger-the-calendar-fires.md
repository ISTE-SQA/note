# 0153 — A reminder is a trigger the calendar fires

- **Status:** accepted
- **Date:** 2026-09-13
- **Related:** [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md), [0053](0053-a-notification-is-something-you-asked-for.md), [0036](0036-a-containers-text-is-its-plugins-answer.md), [0029](0029-an-invitation-goes-by-the-channel-and-a-series-is-one-container.md), [0021](0021-a-records-fields-are-configuration-and-its-prose-is-a-page.md)

## Context

Three requests arrived together and are one feature: importing `.ics` files into a calendar, marking an
event `low`, `medium` or `high` priority, and a workflow that says "for a high-priority event, remind me a
day before". Nothing could start a workflow _relative to a date stored in a container_: `schedule` fires
on the clock, `container.changed` on an edit, and neither knows that a `calendar-event` has a start.

## Options

- **A platform trigger computed in the workflow tick.** The platform would have to know what an event's
  configuration means, and a repeating event's occurrences are `recurrence.ts`'s business — a plugin file
  the server may not import. A reminder that ignored recurrence would remind about the first standup and
  never the second.
- **The calendar fires at each start and the platform subtracts the lead time.** A trigger is delivered
  when it happens; "a day before" would need a queue of future deliveries per subscription — a scheduler
  for one trigger.
- **The calendar fires once per lead time from a fixed list, and the platform matches the choice
  exactly.** Taken.

## Decision

1. **`calendar.eventUpcoming` is a plugin trigger** ("Before an event") in the calendar manifest. Its
   configuration is `before` — one of nine lead times from "When it starts" to "1 week before"
   (`leadTimes` in `src/lib/upcoming.ts`; the ids are stored in graphs and are stable) — and the
   platform's own `parentId`, which narrows it to one calendar. It fires with the event's title, `when`,
   start, end, location, `priority` and `before`.

2. **The service polls.** Once a minute `service/reminders.ts` reads every event of its type
   (`GET /api/containers/by-type`, a keyset page per 200 events) and asks `remindersBetween` which
   reminders fell due since the last pass — expanding series and skipping occurrences an exception
   replaces, with the same model code the views use ([0029](0029-an-invitation-goes-by-the-channel-and-a-series-is-one-container.md)). Each is delivered to the event's
   **owner** with the dedupe key `event:occurrence:lead`. No per-event timers, nothing to rebuild after a
   restart.

   **It catches up at most fifty minutes** (`maxCatchUpMs`) — under the platform's one-hour dedupe
   window, so a restart can never send a reminder twice, and a reminder for a meeting already over is
   noise.

3. **An `enum` in a trigger's `configSchema` is matched exactly, and its `default` applies to a node that
   was never given a value** (`payloadMatches`, `packages/server/src/workflows/triggers.ts`). Every string
   filter before was a phrase ("Subject contains"): substring matching would make `1h` match `12h`, and a
   node left at its default would have matched all nine lead times. **This is a platform rule**, not a
   calendar case: a choice out of a list means the same for any trigger.

4. **Priority is a field on the trigger's output, not a filter on the trigger.** A picker row, **"Filter
   by priority"** — a `branch` with `preset: "priority"` (`container-model/src/workflow-expressions.ts`)
   — writes the condition from a menu ("High only", "Medium or high", …). The same trigger can then feed
   a graph that treats high and low differently, and the filter is an ordinary branch whose `Yes` wired
   into a notify step's `After` makes the notification conditional.

5. **Priority is stored as a word and mapped to iCalendar's `PRIORITY`** with RFC 5545's bands (1–4
   high, 5 medium, 6–9 low; written as 1, 5, 9). **Setting it does not stamp `changedAt`**: how much a
   meeting matters to me is not something its guests hold an old copy of.

6. **Import is repeatable.** `src/lib/import.ts` plans before it writes: an event is matched by `UID` (or
   by a `UID` that is one of our container ids, which our exports carry); an older `SEQUENCE` is ignored;
   an update overwrites the appointment but keeps the notes page, the guest list and a priority the file
   does not mention. Series land loose in the calendar, exceptions under their series, everything else
   under its month.

## Consequences

- A workflow reminding about an event shared _with_ you does not fire: the owner's graphs hear about the
  owner's events, as with `container.changed`.
- The trigger depends on the calendar service running with its token. Without it nothing fires and
  nothing says so; the service's text projection ([0036](0036-a-containers-text-is-its-plugins-answer.md)) has the same dependency.
- The poll is fine for an instance of people; revisit it for one with thousands of events.
- A tenth lead time is an entry in `leadTimes` and nothing else. A free-form offset would need the
  platform to schedule deliveries — the option turned down above.
