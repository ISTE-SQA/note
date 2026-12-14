import { compareEvents, occurrencesIn, occursOn, readEvent, type EventFields } from "./model.js";
import { comparePeriods, periodType, readPeriod, type Period } from "./periods.js";
import type { ContainerApi } from "@note/plugin-api";
import type { Container } from "@note/protocol";

/**
 * Reading a calendar's entries, which every view and `toText()` needs and none of them should each
 * invent.
 *
 * An entry is a **child container**, so the platform's own paging is what pages it (lazy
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
    /**
     * Which occurrence of a repeating event this row is — the occurrence's own start, as
     * `occurrenceStamp` writes it — and absent for an event that happens once (ADR 0029).
     *
     * The container is the *series*, so this is what tells two chips on two Thursdays apart: it keys
     * the render, and it is what "skip this one" writes into `EXDATE`.
     */
    occurrence?: string;
    /**
     * For a **series**: the `RECURRENCE-ID` of every occurrence somebody has changed, so the rule does
     * not also produce them (ADR 0029).
     *
     * The replacements are entries of their own in the same list — containers filed under the series
     * — so this is one half of a pair, and the half that has to travel with the series is this one:
     * every reader that expands a rule needs it, and there are three of them.
     */
    exceptions?: readonly string[];
}

export interface CalendarEntries {
    entries: CalendarEntry[];
    /** True when {@link maxEntries} stopped the read — the views say so instead of pretending. */
    truncated: boolean;
    /**
     * The year and month folders the read went through. An entry made elsewhere is filed into one of
     * them, so its change names one of these as its parent and never the calendar (2026-12-14).
     */
    folders: string[];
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
    const folders: string[] = [];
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
        folders.push(child.id);
        for (const grandchild of await pagesOf(containers, child.id)) {
            if (grandchild.type !== periodType) {
                take(grandchild);
                continue;
            }
            const month = readPeriod(grandchild);
            if (!month || (wanted && !covers(wanted, month))) {
                continue;
            }
            folders.push(grandchild.id);
            for (const container of await pagesOf(containers, grandchild.id)) {
                take(container);
            }
        }
    }

    const withExceptions = await withOverrides(containers, entries);
    const expanded = window ? expandEntries(withExceptions, window) : withExceptions;
    expanded.sort(compareEvents);
    return { entries: expanded, truncated, folders };
}

/**
 * Reads each series' changed occurrences — the `calendar-event` children of a `calendar-event` — and
 * hands back the list with them in it and every series told which of its occurrences they cover.
 *
 * **One request per repeating series, and none for anything else.** That is the whole cost of the
 * feature at read time, and it is bounded by how many series a calendar has rather than by how many
 * entries it has: a calendar of four hundred appointments with three standups in it makes three of
 * these. They go out together, because they do not depend on each other and a month's view waiting
 * for them one after another is the sort of thing that makes a calendar feel slow.
 *
 * A series that has none — every series, until somebody moves an occurrence — costs one request that
 * answers with an empty page. That is the price of the exceptions being *under* the series, which is
 * what makes a grant on the series reach them (ADR 0112), and it is the right trade: the alternative
 * puts the replacement outside the thing that was shared.
 */
async function withOverrides(containers: ContainerApi, entries: readonly CalendarEntry[]): Promise<CalendarEntry[]> {
    const series = entries.filter((entry) => entry.fields.recurrence);
    if (series.length === 0) {
        return [...entries];
    }
    const found = new Map<string, CalendarEntry[]>(
        await Promise.all(
            series.map(async (entry): Promise<[string, CalendarEntry[]]> => {
                try {
                    const children = (await pagesOf(containers, entry.container.id))
                        .filter((child) => child.type === eventType)
                        .map(toEntry)
                        .filter((child) => child.fields.recurrenceId);
                    return [entry.container.id, children];
                } catch {
                    // A series whose children cannot be read is a series drawn by its rule alone,
                    // which is what it looked like before this existed. Refusing to draw the month
                    // because one exception list is unreachable would be the worse answer.
                    return [entry.container.id, []];
                }
            })
        )
    );

    const out: CalendarEntry[] = [];
    for (const entry of entries) {
        const overrides = found.get(entry.container.id) ?? [];
        out.push(overrides.length > 0 ? { ...entry, exceptions: overrides.map((o) => o.fields.recurrenceId) } : entry);
        out.push(...overrides);
    }
    return out;
}

/**
 * Repeating entries, as one entry per occurrence in the window (ADR 0029).
 *
 * Done here, once, rather than in each of the three grids: everything below this line — the lanes,
 * the placement, the ordering, `entriesOn` — works on an entry with a start and an end, and by
 * expanding at the door none of it had to learn what a rule is.
 *
 * The window is widened by a month either side, for the same reason `monthsOf` widens the fetch: a
 * view asks for what is on screen and the grids draw a few days beyond it.
 */
function expandEntries(entries: readonly CalendarEntry[], window: Window): CalendarEntry[] {
    const from = new Date(window.from.getFullYear(), window.from.getMonth() - 1, 1);
    const to = new Date(window.to.getFullYear(), window.to.getMonth() + 2, 1);
    const out: CalendarEntry[] = [];
    for (const entry of entries) {
        if (!entry.fields.recurrence) {
            out.push(entry);
            continue;
        }
        for (const fields of occurrencesIn(entry.fields, from, to, entry.exceptions)) {
            out.push({ ...entry, fields, occurrence: fields.start });
        }
    }
    return out;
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

/**
 * What Vue keys a chip by, and what tells two occurrences of one series apart (ADR 0029).
 *
 * Not `data-entry`, which stays the container id: that is what `reveal` looks a chip up by, and
 * revealing "the meeting" means the first chip of it on screen. This is the render key, where two
 * chips sharing one would make Vue reuse the wrong node — a daily standup is five chips in a week,
 * all of them the same container.
 */
export function entryKey(entry: CalendarEntry): string {
    return entry.occurrence ? `${entry.container.id}#${entry.occurrence}` : entry.container.id;
}

/** An event container as a calendar entry: its title, or a placeholder, and its fields. */
export function toEntry(container: Container): CalendarEntry {
    return {
        container,
        title: container.title || "Untitled event",
        fields: readEvent(container.config)
    };
}

/** The entries covering one day, in the order a column or a cell draws them. */
export function entriesOn(entries: readonly CalendarEntry[], day: Date): CalendarEntry[] {
    return entries.filter((entry) => occursOn(entry.fields, day, entry.exceptions));
}

/**
 * The calendar's own text projection: what the agent is told when it reads the calendar rather
 * than one event.
 *
 * Bounded to a window around today rather than the whole history, because the useful answer to "what
 * is in my calendar" is this month and the next, and the useless one is four years of standups.
 */
export function calendarToText(
    title: string,
    entries: readonly CalendarEntry[],
    now: Date,
    formatOne: (entry: CalendarEntry) => string
): string {
    const from = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const to = new Date(now.getFullYear(), now.getMonth() + 3, 1);
    const lines = entries
        // A repeating event is expanded here too, and for the same reason the grids expand it: "what
        // is in my calendar" answered with one line for a standup that happens forty times in the
        // window is the wrong half of the appointment (ADR 0029).
        .flatMap((entry) =>
            entry.fields.recurrence
                ? occurrencesIn(entry.fields, from, to, entry.exceptions).map((fields) => ({ ...entry, fields }))
                : [entry]
        )
        .filter((entry) => {
            const at = new Date(entry.fields.start).getTime();
            return Number.isFinite(at) ? at >= from.getTime() && at < to.getTime() : true;
        })
        .sort(compareEvents)
        .map(formatOne);

    return [`${title || "Calendar"} (${lines.length} entries between one month back and three months on)`, ...lines]
        .join("\n")
        .trim();
}
