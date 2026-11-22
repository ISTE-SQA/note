/**
 * Local-calendar day arithmetic: what a month picker needs, and nothing that knows about events.
 *
 * Moved here from the calendar plugin (2026-09-21) together with the fields that draw it, so that
 * a document's timestamp picker and the calendar choose a day with one control.
 *
 * **The calendar's `lib/model.ts` keeps its own copy, on purpose.** That file is reachable from the
 * calendar's backend service, whose image carries four workspace packages and not this one — an
 * import from `@note/ui` there is a pod that cannot start. Eight small functions twice is the price.
 */

/** `YYYY-MM-DD` for a local date — never `toISOString().slice(0, 10)`, which is a day out east of UTC. */
export function formatDay(date: Date): string {
    const month = `${date.getMonth() + 1}`.padStart(2, "0");
    const day = `${date.getDate()}`.padStart(2, "0");
    return `${date.getFullYear()}-${month}-${day}`;
}

/** Local midnight at the start of `date`'s day, as a new `Date`. */
export function startOfDay(date: Date): Date {
    const copy = new Date(date);
    copy.setHours(0, 0, 0, 0);
    return copy;
}

/**
 * `date` moved by whole local calendar days (negative goes back), keeping its time of day — across a DST
 * change too, unlike adding multiples of 24 hours.
 */
export function addDays(date: Date, days: number): Date {
    const copy = new Date(date);
    copy.setDate(copy.getDate() + days);
    return copy;
}

/**
 * The first of the month `months` away from `date`'s month, at local midnight. The day is dropped on
 * purpose: 31 January plus one month would otherwise overflow into March.
 */
export function addMonths(date: Date, months: number): Date {
    const copy = new Date(date.getFullYear(), date.getMonth(), 1, 0, 0, 0, 0);
    copy.setMonth(copy.getMonth() + months);
    return copy;
}

/** Whether two instants fall on the same local calendar day. */
export function sameDay(a: Date, b: Date): boolean {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** The same month of the same year — what the jump-to-month picker marks as where you already are. */
export function sameMonth(a: Date, b: Date): boolean {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth();
}

/**
 * The Monday (or Sunday, or whatever `weekStartsOn` says) on or before `date`.
 *
 * The week does not start on the same day everywhere, and the platform has a locale — so this takes
 * the first day as a parameter and `locale.ts` works out what it should be, rather than this file
 * deciding that everyone is German.
 */
export function startOfWeek(date: Date, weekStartsOn: number): Date {
    const start = startOfDay(date);
    const shift = (start.getDay() - weekStartsOn + 7) % 7;
    return addDays(start, -shift);
}

/**
 * The grid a month view draws: whole weeks, always six of them.
 *
 * Six rather than "as many as the month needs" so that the grid does not change height when you page
 * from February to March — a control that moves under the pointer between two clicks of the same
 * button is the kind of thing that makes a calendar feel cheap.
 */
export function monthGrid(anchor: Date, weekStartsOn: number): Date[][] {
    const first = startOfWeek(new Date(anchor.getFullYear(), anchor.getMonth(), 1), weekStartsOn);
    return Array.from({ length: 6 }, (_, week) =>
        Array.from({ length: 7 }, (_, day) => addDays(first, week * 7 + day))
    );
}
