import type { ContainerApi } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { eventType } from "./events.js";
import type { ParsedEvent } from "./ics.js";
import { eventConfig, occurrenceKey, readEvent, type EventFields } from "./model.js";
import { allChildren, fileFor, periodOf, periodType, refile } from "./periods.js";

/**
 * Importing an `.ics` file into a calendar.
 *
 * Split into a **plan**, which is pure and tested, and a **run**, which is the plan written through the
 * container API. The plan is where every decision is: which events are new, which ones the calendar
 * already holds, and which of those the file actually changes.
 *
 * ### An import is repeatable
 *
 * The same file imported twice must not double the calendar, and a newer export of the same calendar
 * must update it — that is what somebody who re-downloads a course timetable every week expects. The
 * `UID` is what makes that possible: an event is matched by it (and a `UID` that is one of *our* ids,
 * which is what `writeIcs` puts there, matches that container). A file event with no `UID` has no
 * identity to match and is always new.
 *
 * ### What a file may overwrite
 *
 * The appointment — when, where, how it repeats, whether it is cancelled. Not what was added here: the
 * notes page, the guest list, our own answer to an invitation. And a priority set here survives a file
 * that says nothing about priority, because "nothing" is the file not knowing rather than the file
 * saying "none".
 */

export interface ExistingEvent {
    container: Container;
    fields: EventFields;
}

export type ImportStep =
    | {
          kind: "create";
          title: string;
          fields: EventFields;
          /** Set for a changed occurrence: the `UID` of the series to file it under (ADR 0029). */
          seriesUid?: string;
      }
    | { kind: "update"; target: ExistingEvent; title: string; fields: EventFields };

export interface ImportPlan {
    steps: ImportStep[];
    /** Events the calendar already holds exactly as the file says, or holds a newer revision of. */
    unchanged: number;
    /** Components that are not appointments to import: a `REPLY` is somebody's answer, not an event. */
    skipped: number;
}

export interface ImportResult {
    created: number;
    updated: number;
    unchanged: number;
    skipped: number;
    failed: number;
}

/**
 * What importing a calendar file would do against the events already held: which to create or update,
 * how many are unchanged, and how many are not appointments at all.
 */
export function planImport(parsed: readonly ParsedEvent[], existing: readonly ExistingEvent[]): ImportPlan {
    let skipped = 0;
    // The last component for each identity wins, which is what a file edited by appending means.
    const byKey = new Map<string, ParsedEvent>();
    const anonymous: ParsedEvent[] = [];
    for (const event of parsed) {
        if (event.method === "REPLY") {
            skipped += 1;
            continue;
        }
        if (!event.uid) {
            anonymous.push(event);
            continue;
        }
        const occurrence = event.fields.recurrenceId
            ? occurrenceKey(event.fields.recurrenceId, event.fields.allDay)
            : "";
        byKey.set(`${event.uid}\n${occurrence}`, event);
    }

    // Series before their exceptions, so the run has somewhere to file an exception by the time it
    // reaches one.
    const keyed = [...byKey.values()].sort(
        (a, b) => Number(Boolean(a.fields.recurrenceId)) - Number(Boolean(b.fields.recurrenceId))
    );

    const steps: ImportStep[] = [];
    let unchanged = 0;
    for (const event of keyed) {
        const step = stepFor(event, existing);
        if (step) {
            steps.push(step);
        } else {
            unchanged += 1;
        }
    }

    for (const event of anonymous) {
        // An exception with no `UID` names an occurrence of a series it cannot name. The appointment is
        // still real, so it comes in as one — at the time it actually happens.
        steps.push({ kind: "create", title: event.title, fields: { ...fresh(event), recurrenceId: "" } });
    }

    return { steps, unchanged, skipped };
}

/**
 * What one file event with a `UID` does to the calendar: a create, an update, or nothing when the
 * calendar already holds it as the file says or holds a newer revision of it.
 */
function stepFor(event: ParsedEvent, existing: readonly ExistingEvent[]): ImportStep | undefined {
    const match = matchOf(event, existing);
    if (!match) {
        return {
            kind: "create",
            title: event.title,
            fields: fresh(event),
            ...(event.fields.recurrenceId ? { seriesUid: event.uid } : {})
        };
    }
    if (event.sequence < match.fields.sequence) {
        return undefined;
    }
    const fields = fromFile(match.fields, event);
    const same =
        JSON.stringify(eventConfig(fields)) === JSON.stringify(eventConfig(match.fields)) &&
        event.title === match.container.title;
    if (same) {
        return undefined;
    }
    return { kind: "update", target: match, title: event.title, fields };
}

function matchOf(event: ParsedEvent, existing: readonly ExistingEvent[]): ExistingEvent | undefined {
    const occurrence = event.fields.recurrenceId;
    if (!occurrence) {
        return existing.find(
            (candidate) =>
                !candidate.fields.recurrenceId &&
                (candidate.fields.uid === event.uid || (!candidate.fields.uid && candidate.container.id === event.uid))
        );
    }
    const wanted = occurrenceKey(occurrence, event.fields.allDay);
    return existing.find(
        (candidate) =>
            Boolean(candidate.fields.recurrenceId) &&
            candidate.fields.uid === event.uid &&
            occurrenceKey(candidate.fields.recurrenceId, candidate.fields.allDay) === wanted
    );
}

/** A new event from a file component: the appointment, and nobody invited or answering. */
function fresh(event: ParsedEvent): EventFields {
    return readEvent(eventConfig({ ...event.fields, uid: event.uid, invitees: [], myPartstat: "" }));
}

function fromFile(current: EventFields, event: ParsedEvent): EventFields {
    const file = event.fields;
    return {
        ...current,
        start: file.start,
        end: file.end,
        allDay: file.allDay,
        location: file.location,
        // Once the notes are a page (ADR 0021) the page is what people edit, and a file's description
        // must not reappear beside it.
        notes: current.notesId ? current.notes : file.notes,
        recurrence: file.recurrence,
        exdates: file.exdates,
        status: file.status,
        sequence: Math.max(current.sequence, event.sequence),
        organizer: file.organizer ?? current.organizer,
        priority: file.priority || current.priority
    };
}

/**
 * Every event in a calendar, wherever it is filed: loose, under a year or a month, or under its series.
 *
 * Bounded in depth, for the reason `calendarOf` is: a tree that has somehow become a cycle must not
 * become an import that never finishes.
 */
export async function collectEvents(containers: ContainerApi, calendarId: string): Promise<ExistingEvent[]> {
    const found: ExistingEvent[] = [];
    const walk = async (parentId: string, depth: number): Promise<void> => {
        if (depth > 4) {
            return;
        }
        for (const child of await allChildren(containers, parentId)) {
            if (child.type === eventType) {
                found.push({ container: child, fields: readEvent(child.config) });
                await walk(child.id, depth + 1);
            } else if (child.type === periodType) {
                await walk(child.id, depth + 1);
            }
        }
    };
    await walk(calendarId, 0);
    return found;
}

/**
 * Writes a plan. One step failing — a rate limit, an event somebody deleted meanwhile — is counted and
 * the rest carry on, because stopping half-way through a file is the least useful thing an import can do.
 */
export async function runImport(
    containers: ContainerApi,
    calendarId: string,
    locale: string,
    plan: ImportPlan,
    existing: readonly ExistingEvent[],
    onError: (error: unknown) => void = () => undefined
): Promise<ImportResult> {
    const result: ImportResult = {
        created: 0,
        updated: 0,
        unchanged: plan.unchanged,
        skipped: plan.skipped,
        failed: 0
    };

    // Where each series is, by the `UID` its exceptions will quote.
    const series = new Map<string, string>();
    for (const event of existing) {
        if (!event.fields.recurrenceId) {
            series.set(event.fields.uid || event.container.id, event.container.id);
        }
    }

    for (const step of plan.steps) {
        try {
            if (step.kind === "update") {
                const updated = await containers.update(step.target.container.id, {
                    title: step.title,
                    config: eventConfig(step.fields)
                });
                await refile(containers, updated, step.fields, locale);
                result.updated += 1;
                continue;
            }

            await createStep(containers, calendarId, locale, step, series);
            result.created += 1;
        } catch (error) {
            result.failed += 1;
            onError(error);
        }
    }
    return result;
}

/**
 * Writes one create step: under its series when `series` knows the `UID` it quotes, otherwise filed as
 * a standalone appointment. A series it creates is added to `series` for the exceptions after it.
 */
async function createStep(
    containers: ContainerApi,
    calendarId: string,
    locale: string,
    step: Extract<ImportStep, { kind: "create" }>,
    series: Map<string, string>
): Promise<void> {
    let fields = step.fields;
    let parentId: string | undefined = step.seriesUid ? series.get(step.seriesUid) : undefined;
    if (step.seriesUid && !parentId) {
        // The series is not in this calendar or this file. Imported as the appointment it is.
        fields = { ...fields, recurrenceId: "" };
    }
    if (!parentId) {
        // Filed like anything the views make — except a series, which lives loose in the
        // calendar so every month can find it (ADR 0029).
        parentId = fields.recurrence ? calendarId : await fileFor(containers, calendarId, periodOf(fields), locale);
    }
    const created = await containers.create({
        type: eventType,
        parentId,
        title: step.title,
        config: eventConfig(fields)
    });
    if (!fields.recurrenceId && fields.uid) {
        series.set(fields.uid, created.id);
    }
}

/** "Imported 12 events, updated 3." — what the toast says. */
export function describeImport(result: ImportResult): string {
    const parts: string[] = [];
    if (result.created > 0) {
        parts.push(`imported ${result.created} ${result.created === 1 ? "event" : "events"}`);
    }
    if (result.updated > 0) {
        parts.push(`updated ${result.updated}`);
    }
    if (result.unchanged > 0) {
        parts.push(`${result.unchanged} already up to date`);
    }
    if (result.failed > 0) {
        parts.push(`${result.failed} could not be written`);
    }
    if (parts.length === 0) {
        return "There were no events in that file.";
    }
    const sentence = parts.join(", ");
    return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
}
