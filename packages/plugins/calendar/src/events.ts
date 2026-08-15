import { compareEvents, occursOn, readEvent, type EventFields } from "./model.js";
import { comparePeriods, periodType, readPeriod, type Period } from "./periods.js";
import type { ContainerApi, ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";

/**
 * Reading a calendar's entries, which every view and `toText()` needs and none of them should each
 * invent.
 *
 * An entry is a **child container**, so the platform's own paging is what pages it (§5's lazy
 * children, keyset-based since M1). The one thing this module adds is a ceiling: a view draws a
 * month, and a calendar with ten thousand entries in it must not turn opening a month into ten
 * thousand rows over the wire. It stops at {@link maxEntries} and says so, rather than either
 * hanging or silently drawing a part of the truth.
 */

/** Roughly three years of a busy calendar. High enough not to be hit, low enough to bound the fetch. */
export const maxEntries = 2000;

export interface CalendarEntry {
    container: Container;
    title: string;
    fields: EventFields;
}

export interface CalendarEntries {
    entries: CalendarEntry[];
    /** True when {@link maxEntries} stopped the read — the views say so instead of pretending. */
    truncated: boolean;
}

export const eventType = "calendar-event";

/**
 * The span a caller wants entries for. Months either side of it are read as well — see
 * {@link loadEntries} — so this is "what is on screen", not "what to fetch".
 */
export interface Window {
    from: Date;
    to: Date;
}

/**
 * Reads a calendar's entries: the ones filed under `year / month`, and any left loose in the
 * calendar itself.
 *
 * **Scoped, when a window is given.** The folders are what make that possible — a month the view
 * cannot see is a subtree nobody asks for — and it is why they earn their keep beyond the tidiness
 * of the tree: opening a calendar with four years in it used to read four years.
 *
 * The window is **widened by two months back and one forward** before anything is fetched. An entry
 * is filed by the month it *starts* in, so a conference that began in March and runs into April is
 * in March's folder, and asking for April alone would not find it. Two months is where that stops
 * being free and starts being a guess: an entry longer than that, beginning before the window, is
 * not drawn. That is a real limit rather than a rare case explained away, and it is written down in
 * `docs/STATUS.md`.
 *
 * Loose entries are read whatever the window says. There is no folder to skip them by, they are few
 * by construction — they predate the folders, or came from a caller that did not file — and not
 * drawing an event because of where it happens to be stored would be the worst failure available.
 */
export async function loadEntries(
    containers: ContainerApi,
    calendarId: string,
    window?: Window
): Promise<CalendarEntries> {
    const entries: CalendarEntry[] = [];
    const wanted = window ? monthsOf(window) : null;
    let truncated = false;

    const take = (container: Container): void => {
        if (container.type !== eventType) {
            return;
        }
        if (entries.length >= maxEntries) {
            truncated = true;
            return;
        }
        entries.push(toEntry(container));
    };

    for (const child of await pagesOf(containers, calendarId)) {
        if (child.type !== periodType) {
            take(child);
            continue;
        }
        const year = readPeriod(child);
        if (!year || (wanted && !wanted.years.has(year.year))) {
            continue;
        }
        for (const grandchild of await pagesOf(containers, child.id)) {
            if (grandchild.type !== periodType) {
                take(grandchild);
                continue;
            }
            const month = readPeriod(grandchild);
            if (!month || (wanted && !covers(wanted, month))) {
                continue;
            }
            for (const container of await pagesOf(containers, grandchild.id)) {
                take(container);
            }
        }
    }

    entries.sort(compareEvents);
    return { entries, truncated };
}

/** Every child of a container, however many pages it takes. */
async function pagesOf(containers: ContainerApi, parentId: string): Promise<Container[]> {
    const items: Container[] = [];
    let cursor: string | undefined;
    do {
        const page = await containers.children(parentId, { after: cursor, limit: 200 });
        items.push(...page.items);
        cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return items;
}

/** The months a window actually reads: it, plus two back and one on. */
function monthsOf(window: Window): { first: Period; last: Period; years: Set<number> } {
    const start = new Date(window.from.getFullYear(), window.from.getMonth() - 2, 1);
    const end = new Date(window.to.getFullYear(), window.to.getMonth() + 1, 1);
    const first = { year: start.getFullYear(), month: start.getMonth() };
    const last = { year: end.getFullYear(), month: end.getMonth() };
    const years = new Set<number>();
    for (let year = first.year; year <= last.year; year += 1) {
        years.add(year);
    }
    return { first, last, years };
}

function covers(wanted: { first: Period; last: Period }, month: Period): boolean {
    return comparePeriods(month, wanted.first) >= 0 && comparePeriods(month, wanted.last) <= 0;
}

export function toEntry(container: Container): CalendarEntry {
    return {
        container,
        title: container.title || "Untitled event",
        fields: readEvent(container.config)
    };
}

/** The entries covering one day, in the order a column or a cell draws them. */
export function entriesOn(entries: readonly CalendarEntry[], day: Date): CalendarEntry[] {
    return entries.filter((entry) => occursOn(entry.fields, day));
}

/**
 * The calendar's own text projection (§5): what the agent is told when it reads the calendar rather
 * than one event.
 *
 * Bounded to a window around today rather than the whole history, because the useful answer to "what
 * is in my calendar" is this month and the next, and the useless one is four years of standups.
 */
export function calendarToText(
    title: string,
    entries: readonly CalendarEntry[],
    locale: string,
    now: Date,
    formatOne: (entry: CalendarEntry) => string
): string {
    const from = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();
    const to = new Date(now.getFullYear(), now.getMonth() + 3, 1).getTime();
    const lines = entries
        .filter((entry) => {
            const at = new Date(entry.fields.start).getTime();
            return Number.isFinite(at) ? at >= from && at < to : true;
        })
        .map(formatOne);

    return [`${title || "Calendar"} (${lines.length} entries between one month back and three months on)`, ...lines]
        .join("\n")
        .trim();
}

/** Where a plugin's own reads of a container should come from once it is open in a view. */
export function containerOf(ctx: ContainerContext): Container {
    return ctx.container.value;
}
