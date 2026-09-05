import type { IcsEvent } from "./ics.js";
import { readEvent } from "./model.js";
import { allChildren } from "./periods.js";
import { proseText, type ContainerContext } from "@note/plugin-api";

/**
 * The changed occurrences of a series, as components an iCalendar can carry (ADR 0119).
 *
 * The container half of `series.ts`, kept apart from it so that file stays fields-in-fields-out — and
 * kept out of both call sites because it has **two**, and they are the two things this plugin ever
 * does with iCalendar: an export (`toExportBytes`) and an invitation (`invitationFor`). A series that
 * goes out of either without its exceptions describes a meeting at a time everybody involved knows it
 * is not at, in a file that is well-formed, so nothing at either end can detect it.
 */
export async function exceptionsOf(ctx: ContainerContext, seriesId: string): Promise<IcsEvent[]> {
    let children;
    try {
        children = await allChildren(ctx.containers, seriesId);
    } catch {
        // Losing the exceptions makes the message wrong; failing makes it absent. The first is
        // recoverable by the reader noticing, and is what this said before ADR 0119.
        return [];
    }

    const out: IcsEvent[] = [];
    for (const child of children) {
        if (child.type !== "calendar-event") {
            continue;
        }
        const fields = readEvent(child.config);
        if (!fields.recurrenceId) {
            continue;
        }
        // The notes too: an exception is usually the occurrence that had something to say about
        // itself, and "moved to Friday, see the agenda" without the agenda is the half nobody needed.
        const notes = fields.notesId ? await proseText(ctx, fields.notesId) : "";
        out.push({
            title: child.title || "Untitled event",
            fields,
            ...(notes.trim() ? { description: notes.trim() } : {}),
            sequence: fields.sequence
        });
    }
    return out;
}
