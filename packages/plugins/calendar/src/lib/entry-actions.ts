import type { ContainerContext } from "@note/plugin-api";
import type { Ref } from "vue";
import type { CalendarEntry } from "./events.js";
import { invitedAlready, tellInvitees } from "./invitations.js";
import { eventConfig, movedToToday, occurrenceStamp, readEvent, startsAt, type EventFields } from "./model.js";
import { fileFor, periodOf, refile } from "./periods.js";
import { overrideFields, splitPlan } from "./series.js";

/**
 * What the calendar's context menu does to an event (`entry-menu.ts` says what it offers): skipping,
 * splitting and restoring occurrences of a series, duplicating, moving to today, cancelling and
 * deleting — and telling the guests where that is owed (ADR 0029).
 *
 * A module of its own because none of it touches the view's popups or its grid: each action writes
 * containers through the context and reloads, and the view only routes the picked item here.
 */

/** What the actions need from the calendar view: its context, what it has loaded, and how to reload. */
export interface EntryActionScope {
    /** The calendar's context — the calendar, not the event acted on. */
    readonly ctx: ContainerContext;
    /** The entries the view has loaded, which is where a series and its exceptions are looked up. */
    readonly entries: Readonly<Ref<CalendarEntry[]>>;
    /** Whether the reader may edit, read when an action is about to offer to send something. */
    readonly canEdit: Readonly<Ref<boolean>>;
    /** The platform's locale, which names the month folders an entry is filed under. */
    readonly locale: string;
    /** Re-reads the view's entries; awaited after every write, as the view did. */
    readonly load: () => Promise<void>;
}

/**
 * Where an entry goes: `calendar / 2026 / August`, made on the way if this is the first thing that
 * month.
 *
 * A calendar that cannot be filed into still takes the event — loose, as its direct child, which is
 * where everything used to live and which every reader still handles. Filing is how the tree stays
 * legible; it is not a condition of being allowed to keep an appointment.
 */
export async function fileInto(scope: EntryActionScope, fields: EventFields): Promise<string> {
    if (fields.recurrence) {
        // Loose in the calendar, like `refile`: a repeating event belongs to no one month (ADR 0029).
        return scope.ctx.containerId;
    }
    try {
        return await fileFor(scope.ctx.containers, scope.ctx.containerId, periodOf(fields), scope.locale);
    } catch (error) {
        scope.ctx.log.warn("could not file the entry under its month", { error: String(error) });
        return scope.ctx.containerId;
    }
}

/** A menu item chosen on an event chip; the view's `act` reports what fails. */
export async function actOnEvent(scope: EntryActionScope, id: string, entry: CalendarEntry): Promise<void> {
    if (id === "open") {
        // `exact` (ADR 0028): "Open" on a chip means the appointment's own view. This calendar
        // captures it, and capture would hand it straight back here to be flashed where it
        // already is — a menu item that appears to do nothing.
        scope.ctx.ui.open(entry.container.id, { exact: true, permanent: true });
    } else if (id === "skip") {
        // The occurrence stops happening; the series is untouched. This is `EXDATE`, which is
        // what every other client writes for the same gesture — so the meeting is missing
        // from that Thursday in Outlook too, rather than only here.
        const series = readEvent(entry.container.config);
        const stamp = occurrenceStamp(startsAt(entry.fields), series.allDay);
        if (!series.exdates.includes(stamp)) {
            await scope.ctx.containers.update(entry.container.id, {
                config: eventConfig({ ...series, exdates: [...series.exdates, stamp] })
            });
        }
        await scope.load();
    } else if (id === "open-series" && entry.container.parentId) {
        scope.ctx.ui.open(entry.container.parentId, { exact: true, permanent: true });
    } else if (id === "change-one") {
        await changeOne(scope, entry);
    } else if (id === "change-following") {
        await changeFollowing(scope, entry);
    } else if (id === "restore") {
        // The container goes and the rule takes the occurrence back at the time it always
        // said. Nothing is written to the series: it never knew the occurrence had moved.
        await scope.ctx.containers.remove(entry.container.id);
        await scope.load();
    } else if (id === "skip-override") {
        await skipOverride(scope, entry);
    } else if (id === "duplicate") {
        // A copy of *this* occurrence, and only of it: duplicating a series into a second
        // series is not what anybody means by the word, and it is two standups for ever.
        const copied = { ...entry.fields, recurrence: "", exdates: [] };
        await scope.ctx.containers.create({
            type: "calendar-event",
            parentId: await fileInto(scope, copied),
            title: `${entry.title} (copy)`,
            config: eventConfig(copied)
        });
        await scope.load();
    } else if (id === "today") {
        // Stamped as a change to the appointment, exactly as dragging the fields in the editor
        // would be: this is the one gesture out here that moves a meeting, and without the
        // stamp the guests' invitations would silently stop matching (ADR 0029).
        const moved = { ...movedToToday(entry.fields, new Date()), changedAt: new Date().toISOString() };
        await scope.ctx.containers.update(entry.container.id, { config: eventConfig(moved) });
        // Today is very often a different month from wherever it was, and an entry that keeps
        // its old folder after its date changes is what makes the filing stop meaning anything.
        await refile(scope.ctx.containers, entry.container, moved, scope.locale);
        await scope.load();
        await offerUpdate(scope, entry, moved);
    } else if (id === "cancel") {
        await cancelEntry(scope, entry);
    } else if (id === "uncancel") {
        await uncancelEntry(scope, entry);
    } else if (id === "delete") {
        if (await scope.ctx.ui.confirm(`Delete “${entry.title}”?`)) {
            await scope.ctx.containers.remove(entry.container.id);
            await scope.load();
        }
    }
}

/**
 * "Change just this one": mints the exception and opens it (ADR 0029).
 *
 * The exception is created rather than the editor being opened on a copy, because there is no editor
 * that could hold an unsaved one — `EventView` writes as you type. So the gesture is the whole
 * commitment: a container that says "this occurrence, differently", identical to the occurrence until
 * somebody changes something. Identical on purpose: an exception that changed nothing is invisible in
 * every view and in every export, so a person who opens one and thinks better of it has broken
 * nothing, and "put it back in the series" is one item away.
 */
async function changeOne(scope: EntryActionScope, entry: CalendarEntry): Promise<void> {
    const series = readEvent(entry.container.config);
    const fields = overrideFields({
        series,
        occurrence: entry.fields,
        // The identity every other client matches by. An event of ours has no `UID` of its own and
        // borrows its container id — the *series'* id, which is what the exception has to quote.
        seriesUid: series.uid || entry.container.id
    });
    const created = await scope.ctx.containers.create({
        type: "calendar-event",
        parentId: entry.container.id,
        title: entry.title,
        config: eventConfig(fields)
    });
    await scope.load();
    scope.ctx.ui.open(created.id, { exact: true, permanent: true });
}

/**
 * "Change this and all following": the series is stopped before this occurrence and a second one
 * begins at it (ADR 0029).
 *
 * **Written in the order that is safe to interrupt.** The tail is created first, then the exceptions
 * after the seam are moved under it, and only then is the master truncated. A failure anywhere leaves
 * occurrences drawn twice, which is visible and reversible; the other order loses them, which is
 * neither.
 */
async function changeFollowing(scope: EntryActionScope, entry: CalendarEntry): Promise<void> {
    const series = readEvent(entry.container.config);
    const at = startsAt(entry.fields);
    const plan = splitPlan({
        series,
        occurrence: entry.fields,
        at,
        overrides: entry.exceptions ?? [],
        now: new Date()
    });
    if (!plan) {
        scope.ctx.ui.toast("This is where the series starts", {
            description: "Changing it from here is changing the whole series — open it and edit it."
        });
        return;
    }

    const parentId = entry.container.parentId ?? scope.ctx.containerId;
    const tail = await scope.ctx.containers.create({
        type: "calendar-event",
        parentId,
        title: entry.title,
        config: eventConfig(plan.tail)
    });

    // The exceptions after the seam belong to the new series now. They keep their stamps — a
    // `RECURRENCE-ID` is a moment, not a position — so all that changes is which series they hang
    // under, which is also what keeps them inside the grant that covers it (ADR 0112).
    for (const stamp of plan.moved) {
        const override = overrideAt(scope, entry.container.id, stamp);
        if (override) {
            await scope.ctx.containers.move(override.container.id, { parentId: tail.id });
        }
    }

    await scope.ctx.containers.update(entry.container.id, { config: eventConfig(plan.master) });
    await scope.load();
    scope.ctx.ui.open(tail.id, { exact: true, permanent: true });
}

/**
 * "Skip this one" on an occurrence that had already been changed: the exception goes **and** the
 * series is told not to draw that day.
 *
 * Both, because either alone is wrong. Deleting the container alone brings the occurrence back at the
 * rule's time — the meeting people were told had moved, reappearing where it used to be. Writing the
 * `EXDATE` alone leaves an exception for an occurrence the series no longer has, which is a component
 * every other client will either draw as a stray appointment or discard.
 */
async function skipOverride(scope: EntryActionScope, entry: CalendarEntry): Promise<void> {
    const seriesId = entry.container.parentId;
    const series = seriesId ? scope.entries.value.find((row) => row.container.id === seriesId) : undefined;
    if (series) {
        const fields = readEvent(series.container.config);
        const stamp = entry.fields.recurrenceId;
        if (!fields.exdates.includes(stamp)) {
            await scope.ctx.containers.update(series.container.id, {
                config: eventConfig({ ...fields, exdates: [...fields.exdates, stamp] })
            });
        }
    }
    await scope.ctx.containers.remove(entry.container.id);
    await scope.load();
}

/** The exception under `seriesId` that replaces `stamp`, out of what this view has already loaded. */
function overrideAt(scope: EntryActionScope, seriesId: string, stamp: string): CalendarEntry | undefined {
    return scope.entries.value.find((row) => row.container.parentId === seriesId && row.fields.recurrenceId === stamp);
}

/**
 * Sends `method` about `entry`, as `fields` describe it, to everybody who already has an invitation;
 * the stamps it writes go straight onto the entry's container.
 */
function tellEntryGuests(
    scope: EntryActionScope,
    entry: CalendarEntry,
    fields: EventFields,
    method: "REQUEST" | "CANCEL"
): ReturnType<typeof tellInvitees> {
    return tellInvitees({
        ctx: scope.ctx,
        title: entry.title,
        fields,
        method,
        containerId: entry.container.id,
        persist: async (next) => {
            await scope.ctx.containers.update(entry.container.id, { config: eventConfig(next) });
        }
    });
}

/**
 * Offers to tell the guests that a meeting has moved, from out here (ADR 0029).
 *
 * A `confirm` rather than the event screen's bar, because there is no screen to put a bar on: the
 * chip is half a line high and the gesture that moved it is already over. Declining is safe — the
 * stamp `act` wrote stays on the event, so the bar is waiting the next time it is opened, and the
 * offer is never the last chance to make it.
 *
 * Silent when nobody has been invited yet, which is most events.
 */
async function offerUpdate(scope: EntryActionScope, entry: CalendarEntry, moved: EventFields): Promise<void> {
    const recipients = invitedAlready(moved);
    if (recipients.length === 0 || !scope.canEdit.value) {
        return;
    }
    const yes = await scope.ctx.ui.confirm("Tell the people who are coming?", {
        description:
            `${recipients.length === 1 ? "One person has" : `${recipients.length} people have`} the old time. ` +
            "They will get an update on the channel they were invited on.",
        confirmLabel: "Send update"
    });
    if (!yes) {
        return;
    }
    const outcome = await tellEntryGuests(scope, entry, moved, "REQUEST");
    await scope.load();
    scope.ctx.ui.toast(outcome.failed === 0 ? "Everybody has the new time" : `${outcome.failed} could not be told`, {
        kind: outcome.failed === 0 ? "success" : "warning"
    });
}

/**
 * Calls a meeting off from the grid: the same `METHOD:CANCEL` the event screen sends, and the event
 * kept and marked rather than deleted (ADR 0029).
 */
async function cancelEntry(scope: EntryActionScope, entry: CalendarEntry): Promise<void> {
    const recipients = entry.fields.organizer ? [] : invitedAlready(entry.fields);
    if (recipients.length === 0) {
        // Nobody to tell: only the mark, which "Not cancelled" takes back, so no question first.
        await scope.ctx.containers.update(entry.container.id, {
            config: eventConfig({ ...readEvent(entry.container.config), status: "CANCELLED" })
        });
        await scope.load();
        return;
    }
    const yes = await scope.ctx.ui.confirm(`Cancel “${entry.title}”?`, {
        description:
            `${recipients.length === 1 ? "One person" : `${recipients.length} people`} will be told it is off. ` +
            "The event stays in the calendar, marked cancelled.",
        confirmLabel: "Cancel the event"
    });
    if (!yes) {
        return;
    }
    const outcome = await tellEntryGuests(scope, entry, entry.fields, "CANCEL");
    await scope.load();
    scope.ctx.ui.toast(
        outcome.failed === 0
            ? "Cancelled, and everybody has been told"
            : `Cancelled — ${outcome.failed} could not be told`,
        { kind: outcome.failed === 0 ? "success" : "warning" }
    );
}

/**
 * Takes the mark back. Guests who were told it was off are not mailed from a menu: the change is
 * stamped, so the event's own "send update" bar offers to tell them it is on again (ADR 0029).
 */
async function uncancelEntry(scope: EntryActionScope, entry: CalendarEntry): Promise<void> {
    const fields = readEvent(entry.container.config);
    const told = !fields.organizer && invitedAlready(fields).length > 0;
    await scope.ctx.containers.update(entry.container.id, {
        config: eventConfig({ ...fields, status: "", ...(told ? { changedAt: new Date().toISOString() } : {}) })
    });
    await scope.load();
}
