import { toEntry } from "./events.js";
import { writeIcs, type IcsEvent } from "./ics.js";
import { readEvent } from "./model.js";
import type { Container } from "@note/protocol";

/**
 * An event as the iCalendar it exports to — one function for the page and for the service (ADR 0006).
 *
 * The service writes the file when an export is asked for, and the page's `toExportBytes` writes it
 * when the render service has to instead. Two copies of this would be two answers to "what does this
 * appointment say", and the four properties that separate an export from an invitation (ADR 0006) are
 * exactly the kind of thing one copy keeps and the other forgets. So nothing here reaches for a
 * platform: what differs between the two callers — how a child is listed, how notes are read — is
 * handed in as an {@link ExportReader}, and this file imports nothing a service image lacks.
 */

/** How the two callers reach what an event's file is made of. */
export interface ExportReader {
    /** Every child of a container. */
    children(containerId: string): Promise<Container[]>;
    /**
     * The markdown of an event's notes document — "" for one that will not open, which reads the same.
     * `eventId` is the event whose `notesId` named it, so a reader that cannot trust the id can check
     * where the document lives (see {@link notesUnder}).
     */
    notes(notesId: string, eventId: string): Promise<string>;
}

/**
 * A notes reader that only reads a document filed under the event that names it.
 *
 * The service reads with its type-wide authority rather than as the person asking for the file, and
 * `notesId` is a string in the event's config that anybody who can edit the event can set. Read
 * through that id as given, an export is a way to print somebody else's document into your own
 * `DESCRIPTION`. Notes are created as a child of their event (ADR 0021), so resolving the id among
 * that event's children keeps every real event's notes and turns every other id into "no notes".
 */
export function notesUnder(
    children: ExportReader["children"],
    text: (containerId: string) => Promise<string>
): ExportReader["notes"] {
    return async (notesId, eventId) => {
        let under: Container[];
        try {
            under = await children(eventId);
        } catch {
            return "";
        }
        return under.some((child) => child.id === notesId) ? await text(notesId) : "";
    };
}

/** Whose calendar this is written from, when the event does not name an organiser of its own. */
export interface ExportUser {
    displayName: string;
    email: string;
}

/**
 * The changed occurrences of a series, as components an iCalendar can carry (ADR 0029).
 *
 * The container half of `series.ts`, kept apart from it so that file stays fields-in-fields-out — and
 * kept out of every call site because there are several, and they are the two things this plugin ever
 * does with iCalendar: an export and an invitation (`invitationFor`). A series that goes out of either
 * without its exceptions describes a meeting at a time everybody involved knows it is not at, in a
 * file that is well-formed, so nothing at either end can detect it.
 */
export async function exceptionsFrom(read: ExportReader, seriesId: string): Promise<IcsEvent[]> {
    let children;
    try {
        children = await read.children(seriesId);
    } catch {
        // Losing the exceptions makes the message wrong; failing makes it absent. The first is
        // recoverable by the reader noticing, and is what this said before ADR 0029.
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
        const notes = fields.notesId ? await read.notes(fields.notesId, child.id) : "";
        out.push({
            title: child.title || "Untitled event",
            fields,
            ...(notes.trim() ? { description: notes.trim() } : {}),
            sequence: fields.sequence
        });
    }
    return out;
}

/**
 * The event as iCalendar — a `PUBLISH`, not the `REQUEST` an invitation carries. See the calendar
 * type's `toExportBytes` for why each of `METHOD`, `ATTENDEE`, `ORGANIZER` and `SEQUENCE` is what it is.
 *
 * **A series goes out with its exceptions in it** (ADR 0029), which is the difference between an
 * export that is true and one that is confidently wrong. A weekly meeting with one occurrence moved,
 * written as its rule alone, tells the reader's calendar the meeting is on the Thursday — on a day
 * everybody involved knows it is on the Friday.
 *
 * **An exception exported on its own is exported as an appointment**, with its own id for a `UID` and
 * no `RECURRENCE-ID`. This is `PUBLISH`: "here is an appointment", which is what dropping one
 * occurrence into a message means. A component that says it replaces an occurrence of a series the
 * reader has never been sent is a fragment, and clients file an orphan `RECURRENCE-ID` anywhere from
 * nowhere to the *original* time.
 */
export async function eventAsIcs(container: Container, read: ExportReader, user: ExportUser): Promise<string> {
    const entry = toEntry(container);
    const notes = entry.fields.notesId ? await read.notes(entry.fields.notesId, container.id) : "";
    const organizer = entry.fields.organizer ?? { name: user.displayName, address: user.email };
    const exceptions = entry.fields.recurrence ? await exceptionsFrom(read, container.id) : [];
    const fields = entry.fields.recurrenceId ? { ...entry.fields, recurrenceId: "" } : entry.fields;

    return writeIcs({
        uid: fields.uid && !entry.fields.recurrenceId ? fields.uid : container.id,
        title: entry.title || "Untitled event",
        fields,
        ...(notes.trim() ? { description: notes.trim() } : {}),
        ...(organizer.address ? { organizer } : {}),
        method: "PUBLISH",
        sequence: fields.sequence,
        ...(exceptions.length > 0 ? { overrides: exceptions } : {}),
        now: new Date()
    });
}
