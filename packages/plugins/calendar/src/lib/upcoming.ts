import { isCancelled, occurrenceKey, occurrencesIn, readEvent, startsAt, type EventFields } from "./model.js";

/**
 * "An event is coming up": which reminders fall due in a stretch of time (the `calendar.eventUpcoming`
 * workflow trigger).
 *
 * Pure, and in `src/lib` beside the model rather than in the service, for the reason `model.ts` is
 * imported by the service at all: what "the weekly standup is tomorrow" means has to be the answer the
 * three views give, recurrence and exceptions included, and a second expansion written for the service
 * would be a calendar that reminds you of a Thursday meeting that was moved to Friday.
 *
 * ### Why the lead times are a fixed list
 *
 * The service does not know who is subscribed or with what configuration — that is the platform's
 * business (ADR 0037), and a plugin service only ever says *what happened*. So "one day before" cannot
 * be a number somebody types: the service would have no way to know to fire at it. It fires once for
 * every lead time on this list, each carrying its id in `before`, and the platform matches that id
 * **exactly** against the one the trigger node was set to. Nine choices cover what a reminder menu in
 * any other calendar offers.
 */

export interface LeadTime {
    /** What `before` carries, and what the trigger node's form stores. Stable: stored in graphs. */
    id: string;
    label: string;
    minutes: number;
}

export const leadTimes: LeadTime[] = [
    { id: "0m", label: "When it starts", minutes: 0 },
    { id: "5m", label: "5 minutes before", minutes: 5 },
    { id: "15m", label: "15 minutes before", minutes: 15 },
    { id: "30m", label: "30 minutes before", minutes: 30 },
    { id: "1h", label: "1 hour before", minutes: 60 },
    { id: "2h", label: "2 hours before", minutes: 120 },
    { id: "1d", label: "1 day before", minutes: 24 * 60 },
    { id: "2d", label: "2 days before", minutes: 2 * 24 * 60 },
    { id: "1w", label: "1 week before", minutes: 7 * 24 * 60 }
];

/** One event as the service reads it: enough of a container to address a reminder, and its fields. */
export interface UpcomingSource {
    id: string;
    title: string;
    ownerId: string;
    parentId: string | null;
    config: unknown;
}

export interface Reminder {
    /** The event container — the series for an occurrence of a repeating one. */
    eventId: string;
    ownerId: string;
    title: string;
    /** The occurrence: its own start and end, no rule. */
    fields: EventFields;
    lead: LeadTime;
    /** A stable name for this occurrence, for the delivery's dedupe key. */
    occurrence: string;
}

/**
 * Every reminder whose moment — an occurrence's start minus a lead time — is in `(from, to]`.
 *
 * Half-open on the left so that consecutive ticks, each starting where the last one ended, see every
 * moment exactly once. The platform deduplicates as well (by {@link reminderKey}), which covers a
 * service restarted inside a window, but correctness does not lean on it.
 *
 * Skipped: a cancelled event, one the reader has declined, and the occurrences of a series that an
 * exception replaces — the exception is an event of its own in `sources` and is reminded about at the
 * time it actually happens.
 */
export function remindersBetween(sources: readonly UpcomingSource[], from: Date, to: Date): Reminder[] {
    const parsed = sources.map((source) => ({ source, fields: readEvent(source.config) }));

    // The `RECURRENCE-ID`s of each series' exceptions, keyed by the series (their parent).
    const exceptions = new Map<string, string[]>();
    for (const { source, fields } of parsed) {
        if (fields.recurrenceId && source.parentId) {
            exceptions.set(source.parentId, [...(exceptions.get(source.parentId) ?? []), fields.recurrenceId]);
        }
    }

    const reminders: Reminder[] = [];
    for (const lead of leadTimes) {
        const shift = lead.minutes * 60_000;
        const after = from.getTime() + shift;
        const until = to.getTime() + shift;
        for (const { source, fields } of parsed) {
            if (isCancelled(fields) || fields.myPartstat === "DECLINED" || !fields.start) {
                continue;
            }
            // `occurrencesIn` answers what *overlaps* a window; what is wanted is what *starts* in it,
            // so the window is asked for and then narrowed. `+ 1` makes its exclusive end inclusive.
            const candidates = occurrencesIn(
                fields,
                new Date(after),
                new Date(until + 1),
                exceptions.get(source.id) ?? []
            );
            for (const occurrence of candidates) {
                const begins = startsAt(occurrence).getTime();
                if (!(begins > after && begins <= until)) {
                    continue;
                }
                reminders.push({
                    eventId: source.id,
                    ownerId: source.ownerId,
                    title: source.title || "Untitled event",
                    fields: occurrence,
                    lead,
                    occurrence: occurrenceKey(occurrence.start, occurrence.allDay)
                });
            }
        }
    }
    return reminders;
}

/** What makes one reminder one delivery, however many times a tick sees it. */
export function reminderKey(reminder: Reminder): string {
    return `${reminder.eventId}:${reminder.occurrence}:${reminder.lead.id}`;
}
