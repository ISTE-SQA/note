/**
 * Everything about an event that is not a component: what its fields are, how they are stored, and
 * the date arithmetic the three views are built out of.
 *
 * No imports, no framework, no `Date.now()` reached for implicitly — every function that needs "now"
 * or "today" is handed one. That is what makes the month grid and the overlap rules testable, and it
 * is the only defence against the class of bug this file is made of: a calendar that is right in one
 * time zone, one locale, or one half of the year.
 */

export interface EventFields {
    /** An ISO instant (`2026-08-20T12:00:00.000Z`), or `YYYY-MM-DD` when {@link allDay}. */
    start: string;
    /**
     * The same shape as {@link start}.
     *
     * For a timed event this is the instant it ends. For an all-day event it is the **last day**,
     * inclusive — `start === end` is a one-day event. ICS says the opposite (its `DTEND` is
     * exclusive) and `ics.ts` converts on the way in, because inclusive is what a person means by
     * "the 20th to the 22nd" and this is the value they will see in the editor.
     */
    end: string;
    allDay: boolean;
    location: string;
    /**
     * The notes, as characters, from before they were a page.
     *
     * Still read — an event mirrored from an invitation arrives with its description here, and every
     * event written before ADR 0024 has its notes here — and no longer written by the editor. The
     * first time such an event is opened, this is carried into {@link notesId}'s document and
     * cleared; until then it is what {@link eventToText} shows the agent.
     */
    notes: string;
    /**
     * The `document` container holding this event's notes, once somebody has written any (ADR 0024).
     *
     * A pointer rather than "the first document under here", because an event may end up holding
     * more than one page and picking one at random is not a behaviour worth having.
     */
    notesId: string | null;
    /** The container this event was made from — the mail that carried the invitation, usually. */
    source: string | null;
    /** Who is being asked, and how each of them will hear about it (§7.9). */
    invitees: Invitee[];
}

/**
 * One person on the guest list, stored as **a channel and an address** rather than as a person.
 *
 * That is the deliberate part. A contact picked out of chat and a mail address somebody typed are
 * the same kind of thing here, so writing to a colleague nobody has met yet is not a special case
 * with a worse UI — it is the ordinary one. `containerId` is filled in when the invitee came from
 * something openable, and is only ever a convenience.
 *
 * What is *not* here: whether they said yes. Replies come back as mail and as messages, and reading
 * them is `calendar.readInvitation`'s side of the world (§7.9); a `PARTSTAT` written here by nobody
 * would be a field that always says "no answer".
 */
export interface Invitee {
    channel: "mail" | "chat";
    /** The mail address or the chat handle. Identifies them on that channel, and dedupes the list. */
    address: string;
    name: string;
    /** The plugin that will deliver to them, remembered so the list can say how before it is sent. */
    providerId: string;
    /** The person container this came from, when it came from one. */
    containerId?: string;
    /** The account it was found through — the mailbox, the chat server — so the invitation goes out
     * from the same one rather than from whichever is first. */
    via?: string;
    /** When the invitation went, ISO. Absent while it has not. */
    sentAt?: string;
    /**
     * The message that carried it: the mail in `Sent`, the message in the conversation.
     *
     * What turns "invited at 09:12" from an assertion into something openable — the words that were
     * actually sent, on the channel they went out on. Absent when the channel's plugin could not name
     * it, which is a link this row does without rather than an invitation in doubt.
     */
    messageId?: string;
    /** What the channel said when it did not go. Cleared by a send that works. */
    error?: string;
}

export const emptyFields: EventFields = {
    start: "",
    end: "",
    allDay: false,
    location: "",
    notes: "",
    notesId: null,
    source: null,
    invitees: []
};

const dateOnly = /^\d{4}-\d{2}-\d{2}$/;

/** Whether a stored value is a plain `YYYY-MM-DD` rather than an instant. */
export function isDateOnly(value: string): boolean {
    return dateOnly.test(value);
}

/**
 * Reads `container.config` into fields, tolerating everything: a container created by the "New…"
 * menu has no config at all, one created by the agent may have half of it, and one written by an
 * older version of this plugin may have fields this one does not know.
 */
export function readEvent(config: unknown, fallbackNow: Date = new Date()): EventFields {
    const raw = (config ?? {}) as Record<string, unknown>;
    const string = (value: unknown): string => (typeof value === "string" ? value : "");
    const allDay = raw.allDay === true;

    let start = string(raw.start);
    if (!start) {
        const defaults = defaultFields(fallbackNow, allDay);
        start = defaults.start;
    }
    let end = string(raw.end);
    if (!end || !endIsAfterStart(start, end, allDay)) {
        end = defaultEnd(start, allDay);
    }

    return {
        start,
        end,
        allDay,
        location: string(raw.location),
        notes: string(raw.notes),
        notesId: typeof raw.notesId === "string" && raw.notesId.length > 0 ? raw.notesId : null,
        source: typeof raw.source === "string" && raw.source.length > 0 ? raw.source : null,
        invitees: readInvitees(raw.invitees)
    };
}

/**
 * The guest list, defensively.
 *
 * It is `config`, so it is JSON somebody else may have written — the agent through `edit`, an older
 * version of this plugin, a hand-made container. An entry without an address cannot be delivered to
 * and is dropped; everything else is filled in, because an invitee with a missing name is still a
 * person to invite and refusing to draw the list would lose the ones that are fine.
 */
function readInvitees(value: unknown): Invitee[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const seen = new Set<string>();
    const invitees: Invitee[] = [];
    for (const entry of value) {
        if (typeof entry !== "object" || entry === null) {
            continue;
        }
        const raw = entry as Record<string, unknown>;
        const address = typeof raw.address === "string" ? raw.address.trim() : "";
        if (!address) {
            continue;
        }
        const channel = raw.channel === "chat" ? "chat" : "mail";
        const key = `${channel}:${address.toLowerCase()}`;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        invitees.push({
            channel,
            address,
            name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : address,
            providerId: typeof raw.providerId === "string" ? raw.providerId : "",
            ...(typeof raw.containerId === "string" && raw.containerId ? { containerId: raw.containerId } : {}),
            ...(typeof raw.via === "string" && raw.via ? { via: raw.via } : {}),
            ...(typeof raw.sentAt === "string" && raw.sentAt ? { sentAt: raw.sentAt } : {}),
            ...(typeof raw.messageId === "string" && raw.messageId ? { messageId: raw.messageId } : {}),
            ...(typeof raw.error === "string" && raw.error ? { error: raw.error } : {})
        });
    }
    return invitees;
}

/** `channel:address`, lower-cased — what makes two rows the same person on the same channel. */
export function inviteeKey(invitee: Pick<Invitee, "channel" | "address">): string {
    return `${invitee.channel}:${invitee.address.toLowerCase()}`;
}

/** The inverse: what goes into `container.config`. */
export function eventConfig(fields: EventFields): Record<string, unknown> {
    return {
        start: fields.start,
        end: fields.end,
        allDay: fields.allDay,
        location: fields.location,
        notes: fields.notes,
        notesId: fields.notesId,
        source: fields.source,
        invitees: fields.invitees
    };
}

/** A new event: the next full hour, one hour long — or the whole of `now`'s day. */
export function defaultFields(now: Date, allDay = false): EventFields {
    if (allDay) {
        const day = formatDay(now);
        return { ...emptyFields, allDay: true, start: day, end: day };
    }
    const start = new Date(now);
    start.setMinutes(0, 0, 0);
    start.setHours(start.getHours() + 1);
    const end = new Date(start);
    end.setHours(end.getHours() + 1);
    return { ...emptyFields, start: start.toISOString(), end: end.toISOString() };
}

function defaultEnd(start: string, allDay: boolean): string {
    if (allDay || isDateOnly(start)) {
        return start;
    }
    const end = new Date(start);
    if (Number.isNaN(end.getTime())) {
        return start;
    }
    end.setHours(end.getHours() + 1);
    return end.toISOString();
}

function endIsAfterStart(start: string, end: string, allDay: boolean): boolean {
    if (allDay) {
        return end >= start;
    }
    const a = new Date(start).getTime();
    const b = new Date(end).getTime();
    return Number.isFinite(a) && Number.isFinite(b) && b >= a;
}

// --- instants ---------------------------------------------------------------------------------

/**
 * When the event begins, as a local `Date`.
 *
 * An all-day event begins at local midnight rather than at 00:00 UTC: "the 20th" is the 20th where
 * the person reading it is, and an event stored as a date has no time zone of its own to honour.
 */
export function startsAt(fields: EventFields): Date {
    return fields.allDay || isDateOnly(fields.start) ? localMidnight(fields.start) : new Date(fields.start);
}

/** When it ends. All-day: local midnight *after* the last day, so a one-day event covers its day. */
export function endsAt(fields: EventFields): Date {
    if (fields.allDay || isDateOnly(fields.end)) {
        return addDays(localMidnight(fields.end || fields.start), 1);
    }
    return new Date(fields.end || fields.start);
}

function localMidnight(day: string): Date {
    const [year, month, date] = day.split("-").map((part) => Number(part));
    return new Date(year, (month ?? 1) - 1, date ?? 1, 0, 0, 0, 0);
}

/** `YYYY-MM-DD` for a local date — never `toISOString().slice(0, 10)`, which is a day out east of UTC. */
export function formatDay(date: Date): string {
    const month = `${date.getMonth() + 1}`.padStart(2, "0");
    const day = `${date.getDate()}`.padStart(2, "0");
    return `${date.getFullYear()}-${month}-${day}`;
}

/** `HH:MM` in local time, for the editor's time input. */
export function formatTime(date: Date): string {
    return `${`${date.getHours()}`.padStart(2, "0")}:${`${date.getMinutes()}`.padStart(2, "0")}`;
}

/** The inverse of {@link formatDay} + {@link formatTime}: what the editor's two inputs mean. */
export function fromDayAndTime(day: string, time: string): Date {
    const [year, month, date] = day.split("-").map(Number);
    const [hours, minutes] = time.split(":").map(Number);
    return new Date(year, (month || 1) - 1, date || 1, hours || 0, minutes || 0, 0, 0);
}

// --- day arithmetic ---------------------------------------------------------------------------

export function startOfDay(date: Date): Date {
    const copy = new Date(date);
    copy.setHours(0, 0, 0, 0);
    return copy;
}

export function addDays(date: Date, days: number): Date {
    const copy = new Date(date);
    copy.setDate(copy.getDate() + days);
    return copy;
}

export function addMonths(date: Date, months: number): Date {
    const copy = new Date(date.getFullYear(), date.getMonth(), 1, 0, 0, 0, 0);
    copy.setMonth(copy.getMonth() + months);
    return copy;
}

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

/** The seven days of `date`'s week. */
export function weekDays(date: Date, weekStartsOn: number): Date[] {
    const first = startOfWeek(date, weekStartsOn);
    return Array.from({ length: 7 }, (_, index) => addDays(first, index));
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

// --- placing events on a grid -------------------------------------------------------------------

/** Whether the event covers any part of `day`. Half-open on both ends: [start, end). */
export function occursOn(fields: EventFields, day: Date): boolean {
    const from = startOfDay(day).getTime();
    const to = addDays(startOfDay(day), 1).getTime();
    const begins = startsAt(fields).getTime();
    const ends = endsAt(fields).getTime();
    if (!Number.isFinite(begins) || !Number.isFinite(ends)) {
        return false;
    }
    // An event with no duration still happens on the day it starts.
    return begins < to && (ends > from || (ends === begins && begins >= from && begins < to));
}

/** All-day first, then by start; ties by title so a list does not reshuffle between renders. */
export function compareEvents(
    a: { fields: EventFields; title: string },
    b: { fields: EventFields; title: string }
): number {
    if (a.fields.allDay !== b.fields.allDay) {
        return a.fields.allDay ? -1 : 1;
    }
    const difference = startsAt(a.fields).getTime() - startsAt(b.fields).getTime();
    return difference !== 0 ? difference : a.title.localeCompare(b.title);
}

/**
 * Where a timed event sits in a day column, as fractions of the day (0 = midnight, 1 = the next).
 *
 * Clamped to the day being drawn, so an event that started yesterday lunchtime and ends tomorrow
 * fills today's column rather than being drawn off the top of it.
 */
export function dayPlacement(fields: EventFields, day: Date): { top: number; height: number } {
    const from = startOfDay(day).getTime();
    const span = addDays(startOfDay(day), 1).getTime() - from;
    const begins = Math.max(startsAt(fields).getTime(), from);
    const ends = Math.min(Math.max(endsAt(fields).getTime(), begins + 15 * 60 * 1000), from + span);
    return { top: (begins - from) / span, height: Math.max((ends - begins) / span, 0.015) };
}

/**
 * One entry's run across one week of the month grid, as columns rather than as pixels.
 *
 * This is what makes a multi-day event *one bar* instead of the same chip repeated in five cells.
 * The week is the unit because a run that crosses a Sunday has to be cut there — the grid has no way
 * to draw a shape that leaves the right-hand edge and comes back in on the left one row down — and
 * {@link WeekSegment.continuesBefore} is how the two halves say they are halves.
 */
export interface WeekSegment<T> {
    entry: T;
    /** The column of the week it starts in, 0–6. */
    startIndex: number;
    /** The column it ends in, **inclusive** — a one-day segment has `start === end`. */
    endIndex: number;
    /** Which stacked row within the week it was given. Every day it covers reserves this lane. */
    lane: number;
    /** It began before this week, or ends after it: the bar is drawn flat against that edge. */
    continuesBefore: boolean;
    continuesAfter: boolean;
}

/**
 * Places a week's entries into lanes, so that a bar never overlaps another and every cell agrees
 * about which row an event is on.
 *
 * The lane is the whole point. A month cell that simply lists what happens on its day puts a
 * Wednesday event on the first line of Wednesday and the second line of Thursday, which is why a
 * continuous bar cannot be drawn from per-cell lists at all: the run has to reserve *one* row for
 * its whole width, and everything shorter has to flow around it. So the longest runs are laid first
 * and each one takes the lowest lane that is free for every column it covers — the greedy interval
 * colouring, which is optimal for intervals and stable enough that adding an event does not reshuffle
 * the ones already on screen.
 */
export function layOutWeek<T extends { fields: EventFields; title: string }>(
    entries: readonly T[],
    week: readonly Date[]
): WeekSegment<T>[] {
    if (week.length === 0) {
        return [];
    }
    const weekStart = startOfDay(week[0]).getTime();
    const weekEnd = addDays(startOfDay(week[week.length - 1]), 1).getTime();

    const spans: WeekSegment<T>[] = [];
    for (const entry of entries) {
        let startIndex = -1;
        let endIndex = -1;
        week.forEach((day, index) => {
            if (occursOn(entry.fields, day)) {
                if (startIndex < 0) {
                    startIndex = index;
                }
                endIndex = index;
            }
        });
        if (startIndex < 0) {
            continue;
        }
        spans.push({
            entry,
            startIndex,
            endIndex,
            lane: 0,
            continuesBefore: startsAt(entry.fields).getTime() < weekStart,
            continuesAfter: endsAt(entry.fields).getTime() > weekEnd
        });
    }

    // Longest first, so a run across the week is not made to hop over a Tuesday lunch that happened
    // to be laid down before it. Ties fall back to the order every other view uses.
    spans.sort((a, b) => b.endIndex - b.startIndex - (a.endIndex - a.startIndex) || compareEvents(a.entry, b.entry));

    const lanes: boolean[][] = [];
    for (const span of spans) {
        let lane = 0;
        for (;;) {
            if (!lanes[lane]) {
                lanes[lane] = new Array(week.length).fill(false);
            }
            const free = lanes[lane].every(
                (taken, index) => !taken || index < span.startIndex || index > span.endIndex
            );
            if (free) {
                for (let index = span.startIndex; index <= span.endIndex; index += 1) {
                    lanes[lane][index] = true;
                }
                span.lane = lane;
                break;
            }
            lane += 1;
        }
    }

    return spans;
}

// --- ranges a drag means -------------------------------------------------------------------------

/** Rounds a time **down** to a `minutes` boundary — what a drag across the hour grid snaps to. */
export function snapTime(date: Date, minutes: number): Date {
    const copy = new Date(date);
    copy.setSeconds(0, 0);
    copy.setMinutes(Math.floor(copy.getMinutes() / minutes) * minutes);
    return copy;
}

/**
 * The event a drag across the hour grid describes.
 *
 * Either end may be the one the pointer went down on — dragging upwards from four o'clock is how
 * people select the hour before it — so the two are sorted rather than trusted, and a drag that never
 * moved still means something an hour long rather than an event of no duration.
 */
export function timedRange(from: Date, to: Date, minimumMinutes = 30): EventFields {
    const first = Math.min(from.getTime(), to.getTime());
    const last = Math.max(from.getTime(), to.getTime());
    const start = new Date(first);
    const end = new Date(Math.max(last, first + minimumMinutes * 60 * 1000));
    return { ...emptyFields, start: start.toISOString(), end: end.toISOString() };
}

/** The same for a drag across whole days. Both ends inclusive, which is what {@link EventFields} stores. */
export function allDayRange(from: Date, to: Date): EventFields {
    const first = from.getTime() <= to.getTime() ? from : to;
    const last = from.getTime() <= to.getTime() ? to : from;
    return { ...emptyFields, allDay: true, start: formatDay(first), end: formatDay(last) };
}

/**
 * The same event, moved to today — keeping its time of day and, crucially, how long it is.
 *
 * A three-day workshop moved to today is still three days. Rebuilding it from a default instead
 * silently turned it into a one-day event, which is the kind of edit nobody notices until the two
 * days that vanished were needed.
 */
export function movedToToday(fields: EventFields, now: Date): EventFields {
    if (fields.allDay) {
        const days = Math.round((endsAt(fields).getTime() - startsAt(fields).getTime()) / 86_400_000) - 1;
        const start = startOfDay(now);
        return { ...fields, start: formatDay(start), end: formatDay(addDays(start, Math.max(days, 0))) };
    }
    const begins = startsAt(fields);
    const target = startOfDay(now);
    target.setHours(begins.getHours(), begins.getMinutes(), 0, 0);
    const length = endsAt(fields).getTime() - begins.getTime();
    return {
        ...fields,
        start: target.toISOString(),
        end: new Date(target.getTime() + (length > 0 ? length : 3_600_000)).toISOString()
    };
}

// --- text ---------------------------------------------------------------------------------------

/**
 * "Thu 20 Aug 2026, 14:00–15:00" — one line saying when, in the platform's locale.
 *
 * `Intl` does the formatting rather than a table of month names in this file: the shell knows the
 * locale, the browser knows what that locale looks like, and a calendar is the last place to invent
 * a second opinion about it.
 */
export function formatWhen(fields: EventFields, locale: string): string {
    const begins = startsAt(fields);
    const ends = endsAt(fields);
    if (Number.isNaN(begins.getTime())) {
        return "";
    }
    const day = new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
    const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" });

    if (fields.allDay) {
        const lastDay = addDays(ends, -1);
        return sameDay(begins, lastDay)
            ? `${day.format(begins)}, all day`
            : `${day.format(begins)} – ${day.format(lastDay)}`;
    }
    return sameDay(begins, ends)
        ? `${day.format(begins)}, ${time.format(begins)}–${time.format(ends)}`
        : `${day.format(begins)}, ${time.format(begins)} – ${day.format(ends)}, ${time.format(ends)}`;
}

/**
 * The text projection of one event (§5) — what the agent reads and what an export prints.
 *
 * Every line is labelled, because this is read without the layout that would otherwise say what a
 * bare date at the top of a block means.
 */
export function eventToText(title: string, fields: EventFields, locale: string): string {
    const lines = [title || "Untitled event", `When: ${formatWhen(fields, locale)}`];
    if (fields.location) {
        lines.push(`Where: ${fields.location}`);
    }
    if (fields.notes) {
        lines.push("", fields.notes);
    }
    return lines.join("\n");
}
