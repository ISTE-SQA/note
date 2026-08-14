import { compareEvents, occursOn, readEvent, type EventFields } from "./model.js";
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

export async function loadEntries(
    containers: ContainerApi,
    calendarId: string,
    signal?: { aborted: boolean }
): Promise<CalendarEntries> {
    const entries: CalendarEntry[] = [];
    let cursor: string | undefined;
    let truncated = false;

    do {
        const page = await containers.children(calendarId, { after: cursor, limit: 200 });
        for (const container of page.items) {
            if (container.type !== eventType) {
                continue;
            }
            entries.push(toEntry(container));
        }
        cursor = page.nextCursor ?? undefined;
        if (entries.length >= maxEntries) {
            truncated = Boolean(cursor);
            break;
        }
    } while (cursor && !signal?.aborted);

    entries.sort(compareEvents);
    return { entries, truncated };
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
