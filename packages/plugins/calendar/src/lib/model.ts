import { expand, parseRule } from "./recurrence.js";

/**
 * Everything about an event that is not a component: what its fields are, how they are stored, and
 * the date arithmetic the three views are built out of.
 *
 * One import — `recurrence.ts`, which is the same kind of file — no framework, and no `Date.now()`
 * reached for implicitly: every function that needs "now" or "today" is handed one. That is what makes the month grid and the overlap rules testable, and it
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
     * event written before ADR 0021 has its notes here — and no longer written by the editor. The
     * first time such an event is opened, this is carried into {@link notesId}'s document and
     * cleared; until then it is what {@link eventToText} shows the agent.
     */
    notes: string;
    /**
     * The `document` container holding this event's notes, once somebody has written any (ADR 0021).
     *
     * A pointer rather than "the first document under here", because an event may end up holding
     * more than one page and picking one at random is not a behaviour worth having.
     */
    notesId: string | null;
    /** The container this event was made from — the mail that carried the invitation, usually. */
    source: string | null;
    /** Who is being asked, and how each of them will hear about it (§7.9). */
    invitees: Invitee[];
    /**
     * The `RRULE` value, verbatim — `FREQ=WEEKLY;BYDAY=TH` — or empty when this happens once
     * (ADR 0029).
     *
     * Stored as the rule rather than as expanded occurrences, which is the whole difference between
     * a calendar and a list of dates: a weekly meeting moved to Wednesdays is one edit, and an
     * invitation that arrives with a rule leaves with the same one. `recurrence.ts` reads it, and
     * keeps the parts it cannot expand so that a round trip loses nothing.
     */
    recurrence: string;
    /**
     * Occurrences of {@link recurrence} that do not happen — iCalendar's `EXDATE`.
     *
     * ISO instants, or `YYYY-MM-DD` for an all-day series. This is what "skip this one" writes, and
     * what an incoming invitation's own exceptions are kept in.
     */
    exdates: string[];
    /**
     * The occurrence this event **replaces**, when it is one changed occurrence of a series
     * (iCalendar's `RECURRENCE-ID`) — and empty for everything else.
     *
     * The occurrence's **original** start, as `occurrenceStamp` writes it: the moment the rule put it
     * at, not the moment it was moved to. That is the whole point of the value — a meeting moved from
     * Thursday to Friday is still the answer to "what happened to Thursday", and storing where it
     * ended up would lose the question it answers the second time somebody moves it.
     *
     * An event carrying one is a child of the series it belongs to, which is what makes a grant on
     * the series reach it (ADR 0112), and it never carries a rule of its own.
     */
    recurrenceId: string;
    /**
     * The iCalendar `UID`, when this event came from somebody else's invitation.
     *
     * Empty for an event made here, whose `UID` is its container id (`ics.ts`). It matters for
     * exactly one thing and matters completely for it: a reply, an update or a cancellation is
     * matched by `UID`, so answering an invitation has to quote **theirs** (ADR 0029).
     */
    uid: string;
    /** Who called the meeting, when that was not us. Read from `ORGANIZER`, never guessed. */
    organizer: { name: string; address: string } | null;
    /**
     * Our own answer to an invitation: `ACCEPTED`, `DECLINED`, `TENTATIVE`, or empty for an event
     * nobody invited us to.
     *
     * Separate from {@link invitees}, which is the guest list of an event *we* organise. An event has
     * one of the two — a meeting somebody else called has an organizer and this, a meeting we called
     * has a guest list — and both are the same fact seen from opposite ends.
     */
    myPartstat: Partstat | "";
    /** `CANCELLED` once the organizer has called it off, and empty otherwise. */
    status: "" | "CANCELLED";
    /**
     * iCalendar's `SEQUENCE`: how many times this event has been sent out.
     *
     * Incremented when an invitation is re-sent after a change, because that is how every other
     * client tells an update from a duplicate — a `REQUEST` with the same sequence is ignored.
     */
    sequence: number;
    /**
     * When the appointment last moved in a way the guests would need to be told about — the time, the
     * place, the title, the rule it repeats by. ISO, or empty for an event nothing has changed on.
     *
     * Not "when was this container last written": notes, a guest added, an answer coming back and the
     * send itself all write the event without changing the appointment, and each of them would
     * otherwise raise the "these people have the old time" prompt over a change nobody made. Compared
     * against each invitee's `sentAt` by `needsResending` (ADR 0029).
     */
    changedAt: string;
    /**
     * How much this appointment matters to the person whose calendar it is — `low`, `medium`, `high`,
     * or empty for the ordinary case of nobody having said.
     *
     * Three words rather than iCalendar's 1–9, because three is what a person can actually choose
     * between and what a workflow filters on ("for a high-priority event, remind me a day before").
     * `ics.ts` maps to and from `PRIORITY` on the way through, using RFC 5545's own three bands.
     */
    priority: Priority;
}

/** An event's priority, or empty for none. See {@link EventFields.priority}. */
export type Priority = "" | "low" | "medium" | "high";

/** The three that can be chosen, lowest first — the order a picker lists them and a filter ranks them. */
export const priorities: Exclude<Priority, "">[] = ["low", "medium", "high"];

/** A priority, case-insensitively; an empty string for anything that is not one. */
export function readPriority(value: unknown): Priority {
    const lower = typeof value === "string" ? value.trim().toLowerCase() : "";
    return (priorities as string[]).includes(lower) ? (lower as Priority) : "";
}

/** What an attendee can say, in iCalendar's own words. */
export type Partstat = "NEEDS-ACTION" | "ACCEPTED" | "DECLINED" | "TENTATIVE";

/** The four, for a caller validating something that arrived from outside. */
export const partstats: Partstat[] = ["NEEDS-ACTION", "ACCEPTED", "DECLINED", "TENTATIVE"];

/** An attendee's answer, case-insensitively; an empty string for anything that is not one. */
export function readPartstat(value: unknown): Partstat | "" {
    const upper = typeof value === "string" ? value.toUpperCase() : "";
    return (partstats as string[]).includes(upper) ? (upper as Partstat) : "";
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
    /**
     * What they answered, once they have (ADR 0029).
     *
     * Written by a `METHOD:REPLY` coming back through the mirror, never by us: an invitee whose
     * client has said nothing is `NEEDS-ACTION`, and inventing anything else here would be a guest
     * list that answers on their behalf.
     */
    partstat?: Partstat;
    /** When that answer arrived, ISO — so the row can say "accepted on Tuesday" rather than asserting. */
    answeredAt?: string;
}

export const emptyFields: EventFields = {
    start: "",
    end: "",
    allDay: false,
    location: "",
    notes: "",
    notesId: null,
    source: null,
    invitees: [],
    recurrence: "",
    exdates: [],
    recurrenceId: "",
    uid: "",
    organizer: null,
    myPartstat: "",
    status: "",
    sequence: 0,
    changedAt: "",
    priority: ""
};

const dateOnly = /^\d{4}-\d{2}-\d{2}$/;

/** Whether a stored value is a plain `YYYY-MM-DD` rather than an instant. */
export function isDateOnly(value: string): boolean {
    return dateOnly.test(value);
}

/**
 * Whether the organizer has called this off (`STATUS:CANCELLED`).
 *
 * A predicate rather than the comparison written out at each call site: the grids draw a cancelled
 * entry differently, the event view says so at the top, and every one of them is asking the same
 * question of the same field. It also puts the spelling in one place — `status` is a string union, so
 * a mistyped `=== "CANCELED"` is caught, but a mistyped `!== "CANCELED"` is merely always true.
 */
export function isCancelled(fields: EventFields): boolean {
    return fields.status === "CANCELLED";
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
        invitees: readInvitees(raw.invitees),
        recurrence: string(raw.recurrence),
        exdates: Array.isArray(raw.exdates)
            ? raw.exdates.filter((entry): entry is string => typeof entry === "string")
            : [],
        recurrenceId: string(raw.recurrenceId),
        uid: string(raw.uid),
        organizer: readOrganizer(raw.organizer),
        myPartstat: readPartstat(raw.myPartstat),
        status: string(raw.status).toUpperCase() === "CANCELLED" ? "CANCELLED" : "",
        sequence: typeof raw.sequence === "number" && raw.sequence >= 0 ? Math.floor(raw.sequence) : 0,
        changedAt: string(raw.changedAt),
        priority: readPriority(raw.priority)
    };
}

/** `ORGANIZER`, as stored. Null unless there is an address to answer to, which is the only use for it. */
function readOrganizer(value: unknown): { name: string; address: string } | null {
    if (typeof value !== "object" || value === null) {
        return null;
    }
    const raw = value as Record<string, unknown>;
    const address = typeof raw.address === "string" ? raw.address : "";
    return address ? { name: typeof raw.name === "string" ? raw.name : "", address } : null;
}

/** `{ [key]: value }` when `raw[key]` is a non-empty string, `{}` otherwise — an optional text field. */
function textField<K extends string>(raw: Record<string, unknown>, key: K): Partial<Record<K, string>> {
    const value = raw[key];
    return typeof value === "string" && value ? ({ [key]: value } as Partial<Record<K, string>>) : {};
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
            ...textField(raw, "containerId"),
            ...textField(raw, "via"),
            ...textField(raw, "sentAt"),
            ...textField(raw, "messageId"),
            ...textField(raw, "error"),
            // Read back, because `calendar.applyResponse` writes them: an answer that arrived through
            // the mirror was being dropped on the very next read of the event, so the list said "no
            // answer" for everybody however many people had replied — and a re-send then carried that
            // emptiness out to all of them, which is the one thing ADR 0029 added `PARTSTAT` to avoid.
            ...(readPartstat(raw.partstat) ? { partstat: readPartstat(raw.partstat) as Partstat } : {}),
            ...textField(raw, "answeredAt")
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
        invitees: fields.invitees,
        recurrence: fields.recurrence,
        exdates: fields.exdates,
        recurrenceId: fields.recurrenceId,
        uid: fields.uid,
        organizer: fields.organizer,
        myPartstat: fields.myPartstat,
        status: fields.status,
        sequence: fields.sequence,
        changedAt: fields.changedAt,
        priority: fields.priority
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
    return fields.allDay || isDateOnly(fields.start) ? localMidnightOf(fields.start) : new Date(fields.start);
}

/** When it ends. All-day: local midnight *after* the last day, so a one-day event covers its day. */
export function endsAt(fields: EventFields): Date {
    if (fields.allDay || isDateOnly(fields.end)) {
        return addDays(localMidnightOf(fields.end || fields.start), 1);
    }
    return new Date(fields.end || fields.start);
}

/**
 * `YYYY-MM-DD` at midnight **where the reader is**, which is what a day means in a calendar.
 *
 * Exported because three files need exactly this and two of them had grown their own copy: `ics.ts`
 * for `DTEND`'s exclusive last day, and `series.ts` for ordering a bare day against an instant. Never
 * `new Date("2026-08-20")`, which is UTC midnight and therefore the previous day for everybody west
 * of it.
 */
export function localMidnightOf(day: string): Date {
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

/** Local midnight at the start of the date's day, as a new date. */
export function startOfDay(date: Date): Date {
    const copy = new Date(date);
    copy.setHours(0, 0, 0, 0);
    return copy;
}

/** The date that many local days later (or earlier), as a new date. */
export function addDays(date: Date, days: number): Date {
    const copy = new Date(date);
    copy.setDate(copy.getDate() + days);
    return copy;
}

/** The first of the month that many months later (or earlier), at local midnight. */
export function addMonths(date: Date, months: number): Date {
    const copy = new Date(date.getFullYear(), date.getMonth(), 1, 0, 0, 0, 0);
    copy.setMonth(copy.getMonth() + months);
    return copy;
}

/** Whether two dates fall on the same local day. */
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

// --- repeating ------------------------------------------------------------------------------------

/**
 * The occurrences of an event that **begin** inside `[from, to)` — one entry for an event that does
 * not repeat, and one per occurrence for one that does (ADR 0029).
 *
 * Each occurrence is a whole `EventFields` with its own `start` and `end`, so everything downstream —
 * the grids, the placement, the ordering, the text — works on an occurrence exactly as it worked on
 * an event, and none of it had to learn what a rule is. The duration is carried across rather than
 * recomputed: an hour-long meeting is an hour long in every week, including the week the clocks go
 * back.
 *
 * An occurrence named by `EXDATE` is not returned at all. A cancelled series returns nothing.
 *
 * **`except` is the occurrences somebody has changed** — a list of `RECURRENCE-ID` stamps whose
 * replacements are drawn from containers of their own, so the rule must not also produce them here.
 * It is a parameter rather than an `EXDATE` because the two are different things to every other
 * client: an `EXDATE` says the meeting does not happen that day, and an override says it happens
 * differently. Writing one as the other is what makes an exception disappear in Outlook instead of
 * moving (ADR 0029).
 */
export function occurrencesIn(
    fields: EventFields,
    from: Date,
    to: Date,
    except: readonly string[] = []
): EventFields[] {
    if (!fields.recurrence) {
        return startsAt(fields).getTime() < to.getTime() && endsAt(fields).getTime() > from.getTime() ? [fields] : [];
    }
    const rule = parseRule(fields.recurrence);
    if (!rule) {
        // A rule this does not understand still describes an event that happens at least once, and
        // drawing the first occurrence is a better answer than drawing nothing.
        return startsAt(fields).getTime() < to.getTime() && endsAt(fields).getTime() > from.getTime() ? [fields] : [];
    }

    const seed = startsAt(fields);
    const span = Math.max(endsAt(fields).getTime() - seed.getTime(), 0);
    // Widened by the event's own length: an occurrence that began before the window may still be
    // running inside it, and a two-day event is not absent from its second day.
    const reach = new Date(from.getTime() - span);
    const skipped = new Set([...fields.exdates, ...except].map((entry) => occurrenceKey(entry, fields.allDay)));

    return expand(rule, seed, reach, to)
        .filter((occurrence) => !skipped.has(occurrenceKey(occurrenceStamp(occurrence, fields.allDay), fields.allDay)))
        .filter((occurrence) => occurrence.getTime() + span > from.getTime())
        .map((occurrence) => occurrenceOf(fields, occurrence, span));
}

/**
 * One occurrence, as fields of its own: the same event, moved to the day the rule put it on.
 *
 * **The rule is dropped.** An occurrence happens once — that is what it is — and leaving `recurrence`
 * on it makes it a series in its own right, seeded at its own start. That is not a subtle bug: every
 * function downstream that asks "does this happen on that day" would say yes for every later week, so
 * the second Thursday drew two chips, the third drew three, and the month filled up in a triangle. It
 * was invisible to every unit test and obvious in a browser within a second.
 */
export function occurrenceOf(fields: EventFields, start: Date, span: number): EventFields {
    const once = { ...fields, recurrence: "", exdates: [] };
    if (fields.allDay) {
        const days = Math.max(Math.round(span / (24 * 60 * 60 * 1000)) - 1, 0);
        return { ...once, start: formatDay(start), end: formatDay(addDays(start, days)) };
    }
    return { ...once, start: start.toISOString(), end: new Date(start.getTime() + span).toISOString() };
}

/** How one occurrence is named in `EXDATE`, in `RECURRENCE-ID` and in a URL: a day for an all-day series, else an instant. */
export function occurrenceStamp(start: Date, allDay: boolean): string {
    return allDay ? formatDay(start) : start.toISOString();
}

/**
 * Compares exception dates loosely on purpose.
 *
 * Other clients write `EXDATE` and `RECURRENCE-ID` in whatever form they wrote `DTSTART` — floating,
 * zoned, UTC — and two of them for the same occurrence differ in the seconds field alone. Matching on
 * the minute is what makes an exception from Outlook actually skip the meeting it names, and what
 * makes their override of a meeting land on the occurrence it replaces rather than beside it.
 *
 * Exported because the same comparison decides three things now: which occurrences the rule may
 * produce, which override belongs to the occurrence under the cursor, and which overrides a series
 * split takes with it.
 */
export function occurrenceKey(value: string, allDay: boolean): string {
    if (allDay || isDateOnly(value)) {
        return value.slice(0, 10);
    }
    const at = new Date(value);
    return Number.isNaN(at.getTime()) ? value : at.toISOString().slice(0, 16);
}

// --- placing events on a grid -------------------------------------------------------------------

/**
 * Whether the event covers any part of `day`. Half-open on both ends: [start, end).
 *
 * Recurrence-aware, so a caller holding an unexpanded series — the reveal path, a search hit — gets
 * the right answer without having to expand it first.
 */
export function occursOn(fields: EventFields, day: Date, except: readonly string[] = []): boolean {
    if (fields.recurrence) {
        return occurrencesIn(fields, startOfDay(day), addDays(startOfDay(day), 1), except).length > 0;
    }
    return coversDay(fields, day);
}

function coversDay(fields: EventFields, day: Date): boolean {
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

/** Where one block sits across a day column: from `left` for `width`, both as fractions of the column. */
export interface DayColumn {
    left: number;
    width: number;
}

/**
 * Places a day's timed blocks side by side where they overlap, so that two meetings at ten are two
 * narrower blocks rather than one block drawn over the other.
 *
 * Takes the placements `dayPlacement` gave, in the order they are drawn, and answers in the same
 * order. Blocks that overlap, directly or through a chain of others, form a cluster; within it each
 * block takes the leftmost column free at its top — the greedy interval colouring the month's lanes
 * use — and the cluster's column count divides the width. A block then stretches right over any
 * columns no block it overlaps is in, so a long event beside two short consecutive ones does not
 * leave a hole.
 *
 * Overlap is decided on the drawn box rather than on the times: a quarter-hour block is drawn taller
 * than a quarter hour, and two that touch on screen collide on screen.
 */
export function layOutDay(placements: { top: number; height: number }[]): DayColumn[] {
    const order = placements
        .map((placement, index) => ({ index, top: placement.top, bottom: placement.top + placement.height }))
        .sort((a, b) => a.top - b.top || b.bottom - a.bottom || a.index - b.index);
    const result: DayColumn[] = placements.map(() => ({ left: 0, width: 1 }));
    // Fractions of a day do not add up exactly: 9/24 + 1/24 can land a hair past 10/24, and a
    // meeting that ends as the next begins must not be pushed aside by the rounding.
    const epsilon = 1e-9;
    const overlaps = (a: { top: number; bottom: number }, b: { top: number; bottom: number }) =>
        a.top < b.bottom - epsilon && b.top < a.bottom - epsilon;

    let cluster: { index: number; top: number; bottom: number; column: number }[] = [];
    let clusterBottom = -Infinity;
    const flush = () => {
        const count = Math.max(0, ...cluster.map((block) => block.column + 1));
        for (const block of cluster) {
            let span = 1;
            while (
                block.column + span < count &&
                !cluster.some((other) => other.column === block.column + span && overlaps(block, other))
            ) {
                span += 1;
            }
            result[block.index] = { left: block.column / count, width: span / count };
        }
        cluster = [];
        clusterBottom = -Infinity;
    };

    for (const block of order) {
        if (block.top >= clusterBottom - epsilon) {
            flush();
        }
        let column = 0;
        while (cluster.some((other) => other.column === column && overlaps(block, other))) {
            column += 1;
        }
        cluster.push({ ...block, column });
        clusterBottom = Math.max(clusterBottom, block.bottom);
    }
    flush();
    return result;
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

    assignLanes(spans, week.length);

    return spans;
}

/** Gives each span, in the order given, the lowest lane free in every one of the `width` columns it covers. */
function assignLanes(spans: readonly { startIndex: number; endIndex: number; lane: number }[], width: number): void {
    const lanes: boolean[][] = [];
    for (const span of spans) {
        let lane = 0;
        for (;;) {
            if (!lanes[lane]) {
                lanes[lane] = new Array(width).fill(false);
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
 * The occurrence an exception replaces, as fields: where the rule had put it, for as long as this one
 * lasts. Only ever formatted — nothing is stored from it.
 */
function atOriginalTime(fields: EventFields): EventFields {
    if (fields.allDay || isDateOnly(fields.recurrenceId)) {
        const days = Math.round((endsAt(fields).getTime() - startsAt(fields).getTime()) / 86_400_000) - 1;
        const from = localMidnightOf(fields.recurrenceId.slice(0, 10));
        return { ...fields, start: formatDay(from), end: formatDay(addDays(from, Math.max(days, 0))) };
    }
    const span = Math.max(endsAt(fields).getTime() - startsAt(fields).getTime(), 0);
    const from = new Date(fields.recurrenceId);
    return { ...fields, start: from.toISOString(), end: new Date(from.getTime() + span).toISOString() };
}

/**
 * The text projection of one event (§5) — what the agent reads and what an export prints.
 *
 * Every line is labelled, because this is read without the layout that would otherwise say what a
 * bare date at the top of a block means.
 */
export function eventToText(title: string, fields: EventFields, locale: string): string {
    const lines = [title || "Untitled event", `When: ${formatWhen(fields, locale)}`];
    if (fields.recurrenceId) {
        /*
         * Which occurrence this is, and that it is one at all (ADR 0029).
         *
         * Without it the projection of a changed occurrence is word for word the projection of an
         * ordinary appointment with the same title, so the index holds two identical-looking rows for
         * one meeting and a reader — a person searching, or the agent answering "when is the
         * standup" — has no way to tell which of them is the exception or what it is an exception to.
         */
        lines.push(`Instead of: ${formatWhen(atOriginalTime(fields), locale)}`);
    }
    if (fields.location) {
        lines.push(`Where: ${fields.location}`);
    }
    if (fields.priority) {
        lines.push(`Priority: ${fields.priority}`);
    }
    if (fields.notes) {
        lines.push("", fields.notes);
    }
    return lines.join("\n");
}
