import { startsAt, type EventFields } from "./model.js";
import type { ContainerApi } from "@note/plugin-api";
import type { Container } from "@note/protocol";

/**
 * Where an entry is filed: `calendar / 2026 / August / the event`.
 *
 * A calendar accumulates for ever and everything in it is a child of it, so without this the tree
 * row for a calendar a year old opens into a thousand appointments in no order anybody can use. The
 * folders are made as entries land — nobody chooses to create one — which is the whole reason this
 * module exists rather than a "New folder" button.
 *
 * **The truth is in `config`, not in the title.** A folder carries `{ period, year, month }`, so
 * sorting, matching and re-filing never parse a name: the title is a label in whatever locale made
 * it, a person may rename it, and none of that is allowed to break where the next event goes.
 */

export const periodType = "calendar-period";
/** Repeated here rather than imported from `events.ts`, which imports this file. */
const eventType = "calendar-event";

export interface Period {
    /** `month` is absent on a year folder. Months are 0-based, as `Date` has them. */
    year: number;
    month?: number;
}

/** What a year or month folder's config is written as. */
export function periodConfig(period: Period): Record<string, unknown> {
    return period.month === undefined
        ? { period: "year", year: period.year }
        : { period: "month", year: period.year, month: period.month };
}

/** The period a container stands for, or `null` if it is not one of these folders. */
export function readPeriod(container: Container): Period | null {
    const raw = (container.config ?? {}) as Record<string, unknown>;
    if (container.type !== periodType || typeof raw.year !== "number") {
        return null;
    }
    return raw.period === "month" && typeof raw.month === "number"
        ? { year: raw.year, month: raw.month }
        : { year: raw.year };
}

/** "2026", or "August" — the label, in the locale of whoever's browser first needed the folder. */
export function periodTitle(period: Period, locale: string): string {
    if (period.month === undefined) {
        return String(period.year);
    }
    return new Intl.DateTimeFormat(locale, { month: "long" }).format(new Date(period.year, period.month, 1));
}

/** Chronological, which is the only order a year or a month has. */
export function comparePeriods(a: Period, b: Period): number {
    return a.year - b.year || (a.month ?? -1) - (b.month ?? -1);
}

/** The year and month an event belongs to — its **start**, so a run that crosses a boundary files once. */
export function periodOf(fields: EventFields): Period {
    const begins = startsAt(fields);
    return { year: begins.getFullYear(), month: begins.getMonth() };
}

/** Every child of a container, however many pages it takes. */
export async function allChildren(containers: ContainerApi, parentId: string): Promise<Container[]> {
    const items: Container[] = [];
    let cursor: string | undefined;
    do {
        const page = await containers.children(parentId, { after: cursor, limit: 200 });
        items.push(...page.items);
        cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return items;
}

/**
 * Finds the folder for `period` under `parentId`, making it if this is the first entry that needed
 * it, and putting it in its chronological place among the folders already there.
 *
 * The position is worked out rather than appended, because entries do not arrive in order: importing
 * last year's calendar after this year's, or adding a January after a March, would otherwise leave
 * the tree in creation order, which is the disorder this whole module exists to remove.
 */
async function folder(
    containers: ContainerApi,
    parentId: string,
    period: Period,
    locale: string,
    siblings: Container[]
): Promise<Container> {
    const existing = siblings
        .map((container) => ({ container, period: readPeriod(container) }))
        .filter((entry): entry is { container: Container; period: Period } => entry.period !== null);

    const match = existing.find((entry) => comparePeriods(entry.period, period) === 0);
    if (match) {
        return match.container;
    }

    const created = await containers.create({
        type: periodType,
        parentId,
        title: periodTitle(period, locale),
        config: periodConfig(period)
    });

    // Then put it in its place. Creating appends — the create contract carries no index — so this is
    // a second call, and only ever on the first entry of a year or a month.
    const index = existing.filter((entry) => comparePeriods(entry.period, period) < 0).length;
    if (index < existing.length) {
        return containers.move(created.id, { parentId, index });
    }
    return created;
}

/**
 * The container an event with these fields belongs in — `calendar / year / month` — creating what is
 * missing on the way down.
 *
 * Two round trips when the folders already exist, which is the common case, and they are the same two
 * the caller would have made to check. Nothing is cached between calls on purpose: another browser,
 * the agent or the mail plugin may have made this month a second ago, and a cache would file the next
 * event into a folder this tab believes in and nobody else can see.
 */
export async function fileFor(
    containers: ContainerApi,
    calendarId: string,
    period: Period,
    locale: string
): Promise<string> {
    const years = await allChildren(containers, calendarId);
    const year = await folder(containers, calendarId, { year: period.year }, locale, years);
    if (period.month === undefined) {
        return year.id;
    }
    const months = await allChildren(containers, year.id);
    const month = await folder(containers, year.id, period, locale, months);
    return month.id;
}

/**
 * Walks up from an event to the calendar it is in, through however many folders there are.
 *
 * An event does not know which calendar it belongs to — it knows its parent — and the parent is a
 * month whose parent is a year. Bounded, because a tree that has somehow become a cycle must not
 * become an infinite loop in a view.
 */
export async function calendarOf(containers: ContainerApi, container: Container): Promise<Container | null> {
    let current = container;
    for (let step = 0; step < 5; step += 1) {
        if (!current.parentId) {
            return null;
        }
        const parent = await containers.get(current.parentId);
        if (parent.type === "calendar") {
            return parent;
        }
        // A changed occurrence is filed under the series it belongs to (ADR 0029), so the walk is one
        // step longer than the folders alone would make it: exception → series → month → year →
        // calendar. Without this an override could not find its own calendar, and everything that
        // asks — filing, the invitation path, the day view's "which calendar am I in" — answered
        // `null` and quietly did nothing.
        if (parent.type !== periodType && parent.type !== eventType) {
            return null;
        }
        current = parent;
    }
    return null;
}

/**
 * Moves an event into the folder its dates now say it belongs in, if that is not where it already is.
 *
 * Editing a date is the case that makes the filing "automatic" rather than "at creation": an event
 * dragged from March to April, or given a new start in the editor, would otherwise stay filed under
 * March for ever and the folders would slowly stop meaning anything.
 */
export async function refile(
    containers: ContainerApi,
    event: Container,
    fields: EventFields,
    locale: string
): Promise<void> {
    const calendar = await calendarOf(containers, event);
    if (!calendar) {
        // A loose event, or one somewhere this plugin did not put it. Leaving it alone is the honest
        // answer: filing it would move a container out of a place somebody chose.
        return;
    }
    if (fields.recurrenceId) {
        /*
         * A changed occurrence lives under its series and nowhere else (ADR 0029). Filing it by month
         * would move it out from under the thing it belongs to — which is not tidying, it is the
         * container leaving the grant that covered it (ADR 0112) and the series losing the exception
         * that told it not to draw that Thursday.
         */
        return;
    }
    const target = fields.recurrence
        ? // A repeating event is not an event in March (ADR 0029). It is filed loose in the calendar,
          // which is also what makes it *findable*: `loadEntries` reads only the months a view asks
          // for, and a weekly meeting filed under the month it began in would vanish from every month
          // after that one.
          calendar.id
        : await fileFor(containers, calendar.id, periodOf(fields), locale);
    if (target !== event.parentId) {
        await containers.move(event.id, { parentId: target });
    }
}
