import {
    addDays,
    emptyFields,
    formatDay,
    isDateOnly,
    localMidnightOf,
    readPartstat,
    type EventFields,
    type Partstat,
    type Priority
} from "./model.js";

/**
 * Reading an invitation: iCalendar text, and — when there is none — a date written in a sentence.
 *
 * This is the half of the mail → calendar pairing (an invitation or a date detected in a mail creates a
 * calendar entry) that knows what an invitation looks like. It lives in the calendar plugin rather than
 * in mail because mail does not know what an event is, and because the next caller (a document, a chat
 * message) will want exactly the same reading of exactly the same formats.
 *
 * **Time zones are read** (2026-08-26, ADR 0029). `DTSTART;TZID=Europe/Berlin:20260820T140000` used
 * to be taken as 14:00 *local*, which is wrong by an hour or two whenever the invitation and the
 * person reading it are not in the same zone. It said the fix meant shipping a zone database into a
 * plugin bundle — and it does not: the runtime already has one, and `Intl.DateTimeFormat` will name
 * the offset of any instant in any zone. `zonedToInstant` below is that, in twenty lines. A zone the
 * runtime does not know still falls back to local, which is the old behaviour for the old reason.
 *
 * A `VTIMEZONE` block is deliberately ignored. It is a zone definition an invitation carries in case
 * the reader has none, and this reader has a better one.
 */

export interface ParsedEvent {
    title: string;
    fields: EventFields;
    /**
     * What the sender is *doing* — `REQUEST`, `REPLY`, `CANCEL` (RFC 5546) — from the calendar's own
     * `METHOD`, upper-cased, or empty for a plain `.ics` file with no method in it.
     *
     * The whole of two-way invitations hangs off this (ADR 0029): a `REQUEST` is somebody asking, a
     * `REPLY` is somebody answering one of ours, and a `CANCEL` is the organizer calling it off.
     */
    method: string;
    /** The `UID`, verbatim. What matches a reply or a cancellation to the event it is about. */
    uid: string;
    /**
     * `RECURRENCE-ID;RANGE=THISANDFUTURE`, when the sender meant this occurrence **and every one
     * after it** rather than this one alone (RFC 5545 §3.2.13).
     *
     * Read and reported rather than obeyed. Obeying it means splitting a series we do not own — a new
     * `UID` for the tail, which the organizer has never heard of and will overwrite with their next
     * update. The occurrence itself is applied, which is the part that is certainly right, and the
     * caller logs that the range was dropped. It is the least-implemented corner of 5545 and almost
     * nothing sends it; a wrong guess here would be silent and permanent.
     */
    recurrenceRange: "" | "THISANDFUTURE";
    sequence: number;
    /** Everybody the invitation names, and what each of them has said. */
    attendees: { name: string; address: string; partstat: Partstat | "" }[];
}

interface Line {
    name: string;
    params: Record<string, string>;
    value: string;
}

/** Whether this looks like iCalendar at all — cheap enough to run on every attachment. */
export function looksLikeIcs(text: string): boolean {
    return /BEGIN:VCALENDAR/i.test(text);
}

/**
 * What each property of a `VEVENT` writes into the event being read. A property not named here is
 * ignored. `unfold` upper-cases the names, so no key of `Object.prototype` can match one.
 */
const PROPERTY_READERS: Record<string, (current: ParsedEvent, line: Line) => void> = {
    SUMMARY: (current, line) => {
        current.title = unescapeText(line.value);
    },
    LOCATION: (current, line) => {
        current.fields.location = unescapeText(line.value);
    },
    DESCRIPTION: (current, line) => {
        current.fields.notes = unescapeText(line.value);
    },
    DTSTART: (current, line) => {
        const parsed = parseStamp(line);
        if (parsed) {
            current.fields.start = parsed.value;
            current.fields.allDay = parsed.dateOnly;
        }
    },
    DTEND: (current, line) => {
        const parsed = parseStamp(line);
        if (parsed) {
            // ICS ends the day *after* an all-day event; this model stores the last day.
            current.fields.end = parsed.dateOnly
                ? formatDay(addDays(new Date(`${parsed.value}T00:00:00`), -1))
                : parsed.value;
        }
    },
    UID: (current, line) => {
        current.uid = line.value.trim();
        current.fields.uid = current.uid;
    },
    SEQUENCE: (current, line) => {
        const sequence = Number.parseInt(line.value.trim(), 10);
        current.sequence = Number.isFinite(sequence) && sequence >= 0 ? sequence : 0;
        current.fields.sequence = current.sequence;
    },
    STATUS: (current, line) => {
        current.fields.status = line.value.trim().toUpperCase() === "CANCELLED" ? "CANCELLED" : "";
    },
    PRIORITY: (current, line) => {
        current.fields.priority = priorityFromIcs(line.value);
    },
    "RECURRENCE-ID": (current, line) => {
        /*
         * The occurrence this component **replaces**, which is what makes a second `VEVENT`
         * under one `UID` an exception rather than a duplicate. Read through the same
         * `parseStamp` as `DTSTART`, so a zoned `RECURRENCE-ID;TZID=Europe/Berlin` names the
         * same instant our own expansion produced — matching them as text would fail on every
         * invitation from a client that writes its own zone.
         */
        const parsed = parseStamp(line);
        if (parsed) {
            current.fields.recurrenceId = parsed.value;
        }
        if ((line.params.RANGE ?? "").toUpperCase() === "THISANDFUTURE") {
            current.recurrenceRange = "THISANDFUTURE";
        }
    },
    RRULE: (current, line) => {
        // Verbatim, whatever it says. `recurrence.ts` decides what it can expand, and what it
        // cannot expand it still writes back out unchanged.
        current.fields.recurrence = line.value.trim();
    },
    EXDATE: (current, line) => {
        for (const entry of line.value.split(",")) {
            const parsed = parseStamp({ ...line, value: entry });
            if (parsed) {
                current.fields.exdates.push(parsed.value);
            }
        }
    },
    ORGANIZER: (current, line) => {
        const address = mailtoOf(line.value);
        if (address) {
            current.fields.organizer = { name: line.params.CN ?? "", address };
        }
    },
    ATTENDEE: (current, line) => {
        const address = mailtoOf(line.value);
        if (address) {
            current.attendees.push({
                name: line.params.CN ?? "",
                address,
                partstat: readPartstat(line.params.PARTSTAT)
            });
        }
    }
};

/** A `VEVENT` before any of its properties are read: fresh arrays, nothing set. */
function blankEvent(): ParsedEvent {
    return {
        title: "",
        fields: { ...emptyFields, invitees: [], exdates: [] },
        method: "",
        uid: "",
        recurrenceRange: "",
        sequence: 0,
        attendees: []
    };
}

/**
 * Every `VEVENT` in an iCalendar document, in the order they appear.
 *
 * Returns an empty array rather than throwing on anything malformed: this is fed by mail, which is
 * fed by the internet, and a calendar button that explodes on a broken attachment is worse than one
 * that quietly finds nothing.
 */
export function parseIcs(text: string): ParsedEvent[] {
    const events: ParsedEvent[] = [];
    let current = blankEvent();
    let inEvent = false;
    /** `METHOD` is a property of the calendar, above the events, and applies to all of them. */
    let method = "";
    /** Inside a `VTIMEZONE`, whose `DTSTART` is a rule about a zone and not an appointment. */
    let inZone = false;

    for (const line of unfold(text)) {
        if (line.name === "BEGIN" && line.value.toUpperCase() === "VTIMEZONE") {
            inZone = true;
            continue;
        }
        if (line.name === "END" && line.value.toUpperCase() === "VTIMEZONE") {
            inZone = false;
            continue;
        }
        if (inZone) {
            continue;
        }
        if (line.name === "METHOD" && !inEvent) {
            method = line.value.trim().toUpperCase();
            continue;
        }
        if (line.name === "BEGIN" && line.value.toUpperCase() === "VEVENT") {
            inEvent = true;
            current = blankEvent();
            continue;
        }
        if (line.name === "END" && line.value.toUpperCase() === "VEVENT") {
            if (inEvent && current.fields.start) {
                events.push({
                    ...current,
                    title: current.title.trim() || "Event",
                    method,
                    fields: finish(current.fields)
                });
            }
            inEvent = false;
            continue;
        }
        if (!inEvent) {
            continue;
        }

        PROPERTY_READERS[line.name]?.(current, line);
    }
    return events;
}

function finish(fields: EventFields): EventFields {
    return { ...fields, end: fields.end || fields.start };
}

/** `mailto:anna@example.org` → the address. Case-insensitive, because the scheme is. */
function mailtoOf(value: string): string {
    const trimmed = value.trim();
    return /^mailto:/i.test(trimmed) ? trimmed.slice(7).trim() : trimmed.includes("@") ? trimmed : "";
}

/**
 * Physical lines to logical ones. iCalendar folds anything over 75 octets onto a continuation line
 * beginning with a space or a tab, and a `DESCRIPTION` of any length is always folded — so a parser
 * that skips this step reads every long invitation as a truncated one.
 */
function unfold(text: string): Line[] {
    const raw = text.replace(/\r\n/g, "\n").split("\n");
    const joined: string[] = [];
    for (const line of raw) {
        if ((line.startsWith(" ") || line.startsWith("\t")) && joined.length > 0) {
            joined[joined.length - 1] += line.slice(1);
        } else {
            joined.push(line);
        }
    }
    return joined.flatMap((line) => {
        const colon = line.indexOf(":");
        if (colon < 0) {
            return [];
        }
        const [name, ...parameters] = line.slice(0, colon).split(";");
        const params: Record<string, string> = {};
        for (const parameter of parameters) {
            const equals = parameter.indexOf("=");
            if (equals > 0) {
                params[parameter.slice(0, equals).toUpperCase()] = parameter.slice(equals + 1).replace(/^"|"$/g, "");
            }
        }
        return [{ name: name.toUpperCase(), params, value: line.slice(colon + 1) }];
    });
}

function parseStamp(line: Line): { value: string; dateOnly: boolean } | undefined {
    const value = line.value.trim();
    const date = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
    if (date || line.params.VALUE === "DATE") {
        const match = date ?? /^(\d{4})(\d{2})(\d{2})/.exec(value);
        return match ? { value: `${match[1]}-${match[2]}-${match[3]}`, dateOnly: true } : undefined;
    }
    const stamp = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
    if (!stamp) {
        return undefined;
    }
    const [, year, month, day, hour, minute, second, utc] = stamp;
    const wall = { year: +year!, month: +month!, day: +day!, hour: +hour!, minute: +minute!, second: +second! };
    const instant = utc
        ? new Date(Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second))
        : // A zoned time is read in its zone; a floating one has no zone to read and is local, which
          // is what RFC 5545 says it means.
          zonedToInstant(wall, line.params.TZID);
    return Number.isNaN(instant.getTime()) ? undefined : { value: instant.toISOString(), dateOnly: false };
}

interface WallClock {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
}

/**
 * A wall-clock time in a named zone, as an instant (ADR 0029).
 *
 * No zone database is shipped: `Intl.DateTimeFormat` will format any instant in any IANA zone, and
 * the offset at an instant is the difference between what it says and the same instant read as UTC.
 * So — guess that the wall time is UTC, ask what the offset was *there* at that moment, subtract it,
 * and ask once more, because subtracting an hour can cross a daylight-saving boundary and change the
 * answer. Two lookups, exact everywhere except inside the hour that does not exist, where it lands on
 * the hour that does.
 *
 * An unknown zone — a Windows name like `W. Europe Standard Time`, a typo, an old runtime — throws
 * inside `Intl`, and the answer is local time: the previous behaviour, kept for the case it was
 * always right for.
 */
export function zonedToInstant(wall: WallClock, zone: string | undefined): Date {
    const local = (): Date => new Date(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
    if (!zone || zone.toUpperCase() === "UTC") {
        return zone
            ? new Date(Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second))
            : local();
    }
    let format: Intl.DateTimeFormat;
    try {
        format = new Intl.DateTimeFormat("en-US", {
            timeZone: zone,
            hour12: false,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit"
        });
    } catch {
        return local();
    }
    const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
    let instant = guess - offsetAt(format, guess);
    instant = guess - offsetAt(format, instant);
    return new Date(instant);
}

/** How far ahead of UTC the zone was at `instant`, in milliseconds. */
function offsetAt(format: Intl.DateTimeFormat, instant: number): number {
    const parts = new Map<string, string>(
        format.formatToParts(new Date(instant)).map((part) => [String(part.type), part.value])
    );
    const number = (name: string): number => Number.parseInt(parts.get(name) ?? "0", 10);
    // `24` is what some runtimes print for midnight under `hour12: false`.
    const hour = number("hour") % 24;
    const asUtc = Date.UTC(
        number("year"),
        number("month") - 1,
        number("day"),
        hour,
        number("minute"),
        number("second")
    );
    return asUtc - instant;
}

function unescapeText(value: string): string {
    return value.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}

// --- a date written in a sentence -----------------------------------------------------------------

const months: Record<string, number> = {};
for (const [index, names] of [
    ["january", "jan", "januar"],
    ["february", "feb", "februar"],
    ["march", "mar", "märz", "maerz", "mrz"],
    ["april", "apr"],
    ["may", "mai"],
    ["june", "jun", "juni"],
    ["july", "jul", "juli"],
    ["august", "aug"],
    ["september", "sep", "sept"],
    ["october", "oct", "oktober", "okt"],
    ["november", "nov"],
    ["december", "dec", "dezember", "dez"]
].entries()) {
    for (const name of names) {
        months[name] = index;
    }
}

const patterns: RegExp[] = [
    // 2026-08-20
    /\b(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})\b/,
    // 20.08.2026 and 20.8.26 — the German form, and the one the institute's mail is full of.
    /\b(?<day>\d{1,2})\.(?<month>\d{1,2})\.(?<year>\d{2,4})\b/,
    // 20 August 2026 / 20 Aug
    /\b(?<day>\d{1,2})\.?\s+(?<monthName>[A-Za-zÄÖÜäöü]{3,9})\.?(?:\s+(?<year>\d{4}))?\b/,
    // August 20, 2026 / Aug 20
    /\b(?<monthName>[A-Za-zÄÖÜäöü]{3,9})\.?\s+(?<day>\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(?<year>\d{4}))?\b/
];

const timePattern =
    /\b(?<hour>\d{1,2})[:.](?<minute>\d{2})\s*(?<meridiem>am|pm)?|\b(?<hour12>\d{1,2})\s*(?<meridiem12>am|pm)\b/i;

/**
 * The first date in a piece of text, with a time and an end time if they are next to it.
 *
 * Deliberately conservative — one date, the first one, and only formats a person would actually write
 * — because what this produces is not saved behind anyone's back: it fills in an event the user then
 * looks at. A parser that guessed more would be wrong more, in a dialog nobody reads.
 */
export function findEventInText(text: string, now: Date = new Date()): EventFields | undefined {
    const found = firstDate(text, now);
    if (!found) {
        return undefined;
    }
    const { date, rest } = found;
    const times = findTimes(rest);
    if (!times) {
        return { ...emptyFields, allDay: true, start: formatDay(date), end: formatDay(date) };
    }
    const start = new Date(date);
    start.setHours(times.start.hour, times.start.minute, 0, 0);
    const end = new Date(start);
    if (times.end) {
        end.setHours(times.end.hour, times.end.minute, 0, 0);
        if (end.getTime() <= start.getTime()) {
            end.setDate(end.getDate() + 1);
        }
    } else {
        end.setHours(end.getHours() + 1);
    }
    return { ...emptyFields, start: start.toISOString(), end: end.toISOString() };
}

function firstDate(text: string, now: Date): { date: Date; rest: string } | undefined {
    let best: { date: Date; index: number; length: number } | undefined;
    for (const pattern of patterns) {
        const match = pattern.exec(text);
        if (!match?.groups || match.index === undefined) {
            continue;
        }
        const date = toDate(match.groups, now);
        if (date && (!best || match.index < best.index)) {
            best = { date, index: match.index, length: match[0].length };
        }
    }
    if (!best) {
        return undefined;
    }
    // Times are looked for *after* the date, and within a short window: "20.08.2026" followed three
    // paragraphs later by "15:00" is two facts, not one appointment.
    return { date: best.date, rest: text.slice(best.index + best.length, best.index + best.length + 80) };
}

function toDate(groups: Record<string, string | undefined>, now: Date): Date | undefined {
    const day = Number(groups.day);
    const month = groups.monthName ? months[groups.monthName.toLowerCase()] : Number(groups.month) - 1;
    if (!Number.isInteger(day) || month === undefined || !Number.isInteger(month) || month < 0 || month > 11) {
        return undefined;
    }
    let year = groups.year ? Number(groups.year) : now.getFullYear();
    if (groups.year && groups.year.length === 2) {
        year += 2000;
    }
    const date = new Date(year, month, day, 0, 0, 0, 0);
    // A "20 August" with no year means the next one, not one eight months gone.
    if (!groups.year && date.getTime() < startOfToday(now).getTime()) {
        date.setFullYear(date.getFullYear() + 1);
    }
    return date.getDate() === day && date.getMonth() === month ? date : undefined;
}

function startOfToday(now: Date): Date {
    const copy = new Date(now);
    copy.setHours(0, 0, 0, 0);
    return copy;
}

function findTimes(text: string): { start: Clock; end?: Clock } | undefined {
    const start = readClock(text);
    if (!start) {
        return undefined;
    }
    const after = text.slice(start.index + start.length);
    const separator = /^\s*(?:-|–|—|bis|to|until|till)\s*/i.exec(after);
    if (!separator) {
        return { start: start.clock };
    }
    const end = readClock(after.slice(separator[0].length));
    return { start: start.clock, end: end?.index === 0 ? end.clock : undefined };
}

interface Clock {
    hour: number;
    minute: number;
}

function readClock(text: string): { clock: Clock; index: number; length: number } | undefined {
    const match = timePattern.exec(text);
    if (!match?.groups || match.index === undefined) {
        return undefined;
    }
    const meridiem = (match.groups.meridiem ?? match.groups.meridiem12)?.toLowerCase();
    let hour = Number(match.groups.hour ?? match.groups.hour12);
    const minute = Number(match.groups.minute ?? 0);
    if (!Number.isInteger(hour) || hour > 23 || minute > 59) {
        return undefined;
    }
    if (meridiem === "pm" && hour < 12) {
        hour += 12;
    }
    if (meridiem === "am" && hour === 12) {
        hour = 0;
    }
    return { clock: { hour, minute }, index: match.index, length: match[0].length };
}

// --- writing one ----------------------------------------------------------------------------------

/**
 * Sending an invitation: this event as iCalendar, `METHOD:REQUEST` (RFC 5546).
 *
 * It is written here, in the plugin that knows what an appointment is, and handed to whichever
 * channel is delivering it (RFC 6047 calls the mail form iMIP). That split is the whole design: the
 * calendar never learns SMTP, and mail never learns what a `DTEND` means.
 *
 * **`UID` is the event's container id.** An invitation is identified by its `UID` for the rest of its
 * life — a reply quotes it, an update supersedes it, a cancellation names it — so it has to be the id
 * of the thing that will still be here, not one minted per send.
 *
 * Time zones, again, are the known limit `parseIcs` documents above: instants go out as UTC
 * (`...Z`), which is exactly right, and all-day events go out as floating `VALUE=DATE`, which is what
 * every other client does with them.
 */
export function writeIcs(input: {
    uid: string;
    title: string;
    fields: EventFields;
    description?: string;
    organizer?: { name: string; address: string };
    attendees?: { name: string; address: string; partstat?: Partstat }[];
    /**
     * What this iCalendar is *doing* (RFC 5546). `REQUEST` unless said otherwise, which is what an
     * invitation is; `REPLY` for an answer to somebody else's, `CANCEL` for calling one off, and
     * `PUBLISH` for an appointment that is being *shown* to somebody rather than asked of them — which
     * is what an export is. The distinction is not cosmetic: a `REQUEST` makes the sender the
     * organiser of a meeting the reader is now invited to and expected to answer, so attaching one to
     * a message that merely mentions an appointment would invite its readers to a meeting nobody
     * called.
     */
    method?: "REQUEST" | "REPLY" | "CANCEL" | "PUBLISH";
    /**
     * How many times this event has been sent (ADR 0029).
     *
     * The one number that decides whether a client treats an arriving `REQUEST` as an update or as a
     * duplicate to ignore, so a re-send after a change has to carry a higher one than the send before
     * it. A `REPLY` quotes the sequence it is answering.
     */
    sequence?: number;
    /**
     * The occurrences of this series that happen differently — one extra `VEVENT` each, same `UID`,
     * with a `RECURRENCE-ID` naming the occurrence it replaces (ADR 0029).
     *
     * This is what makes an exported or invited series **true**. Without them a meeting moved from the
     * Thursday to the Friday goes out as a rule that still says Thursday, and the reader's calendar is
     * wrong in a way nothing on either end can detect.
     *
     * **Written for a `REQUEST` and a `PUBLISH`, never for a `REPLY` or a `CANCEL`**, and the rule is
     * here rather than at the call sites because it is about what those messages mean: a reply answers
     * one component, and cancelling the master under a `UID` takes the whole series with it (RFC
     * 5546), so listing the exceptions is components the recipient must reconcile against a meeting
     * that is over. A caller may hand them in regardless; this decides.
     */
    overrides?: IcsEvent[];
    /** Stamped by the caller, so this stays a pure function and a test can pin it. */
    now: Date;
}): string {
    const method = input.method ?? "REQUEST";
    const lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Note//Calendar//EN",
        "CALSCALE:GREGORIAN",
        `METHOD:${method}`,
        ...eventBlock({
            uid: input.uid,
            title: input.title,
            fields: input.fields,
            ...(input.description === undefined ? {} : { description: input.description }),
            ...(input.organizer === undefined ? {} : { organizer: input.organizer }),
            ...(input.attendees === undefined ? {} : { attendees: input.attendees }),
            sequence: input.sequence,
            method,
            now: input.now
        })
    ];
    for (const override of method === "REQUEST" || method === "PUBLISH" ? (input.overrides ?? []) : []) {
        lines.push(
            ...eventBlock({
                // **Their `UID`, not one of their own.** An exception is the same meeting as the
                // series; a component with its own id beside it is a second appointment on the
                // reader's calendar rather than a correction to the first.
                uid: input.uid,
                ...override,
                ...(input.organizer === undefined ? {} : { organizer: input.organizer }),
                method,
                now: input.now
            })
        );
    }
    lines.push("END:VCALENDAR");
    return lines.map(fold).join("\r\n") + "\r\n";
}

/** One component of an iCalendar: the appointment itself, or one occurrence of it that differs. */
export interface IcsEvent {
    title: string;
    fields: EventFields;
    description?: string;
    attendees?: { name: string; address: string; partstat?: Partstat }[];
    /** Its own, because an exception is versioned separately from the series it belongs to. */
    sequence?: number;
}

/** `BEGIN:VEVENT` … `END:VEVENT`, unfolded. Everything above decides *which* components there are. */
function eventBlock(
    input: IcsEvent & {
        uid: string;
        organizer?: { name: string; address: string };
        method: "REQUEST" | "REPLY" | "CANCEL" | "PUBLISH";
        now: Date;
    }
): string[] {
    const { fields, method } = input;
    const lines = [
        "BEGIN:VEVENT",
        `UID:${escapeText(input.uid)}`,
        `DTSTAMP:${stampUtc(input.now)}`,
        `SEQUENCE:${Math.max(input.sequence ?? 0, 0)}`,
        `SUMMARY:${escapeText(input.title)}`
    ];
    if (fields.recurrenceId) {
        /*
         * Written in the same form as the series' `DTSTART`, because that is what it names: an
         * all-day series' occurrences are days, and a `RECURRENCE-ID` with a time in it would match
         * none of them. No `RANGE` — this component is about this occurrence, which is the only thing
         * this plugin ever means by it.
         */
        lines.push(
            isDateOnly(fields.recurrenceId) || fields.allDay
                ? `RECURRENCE-ID;VALUE=DATE:${compactDay(fields.recurrenceId.slice(0, 10))}`
                : `RECURRENCE-ID:${stampUtc(new Date(fields.recurrenceId))}`
        );
    }
    if (method === "CANCEL" || fields.status === "CANCELLED") {
        // Both, because clients read one or the other: the method says what this message is, and
        // `STATUS` says what the event has become for anybody who files the message rather than
        // acting on it.
        lines.push("STATUS:CANCELLED");
    }

    lines.push(...whenLines(fields));

    lines.push(...repeatLines(fields));
    if (fields.location) {
        lines.push(`LOCATION:${escapeText(fields.location)}`);
    }
    if (fields.priority) {
        lines.push(`PRIORITY:${priorityToIcs(fields.priority)}`);
    }
    if (input.description) {
        lines.push(`DESCRIPTION:${escapeText(input.description)}`);
    }
    if (input.organizer?.address) {
        lines.push(`ORGANIZER;CN=${escapeParam(input.organizer.name)}:mailto:${input.organizer.address}`);
    }
    lines.push(...attendeeLines(input.attendees ?? [], method));
    lines.push("END:VEVENT");
    return lines;
}

/** `DTSTART` and `DTEND`: dates for an all-day event (the end made exclusive), UTC instants otherwise. */
function whenLines(fields: EventFields): string[] {
    if (fields.allDay || isDateOnly(fields.start)) {
        // `DTEND` is exclusive in iCalendar and inclusive in this plugin (see `EventFields.end`), so
        // the last day goes out as the day after it. The parser undoes this on the way back in.
        return [
            `DTSTART;VALUE=DATE:${compactDay(fields.start)}`,
            `DTEND;VALUE=DATE:${compactDay(formatDay(addDays(localMidnightOf(fields.end), 1)))}`
        ];
    }
    return [`DTSTART:${stampUtc(new Date(fields.start))}`, `DTEND:${stampUtc(new Date(fields.end))}`];
}

/** One `ATTENDEE` line per guest, with their answer, asking for one only in a `REQUEST`. */
function attendeeLines(attendees: NonNullable<IcsEvent["attendees"]>, method: string): string[] {
    const lines: string[] = [];
    for (const attendee of attendees) {
        // What they have actually said, which since ADR 0029 is something this plugin knows: a reply
        // that came back through the mirror is stored against the invitee, and an invitation re-sent
        // after a change carries the guest list as it now stands rather than resetting everybody to
        // "no answer". `NEEDS-ACTION` is still the default, because it is still the truth for
        // somebody who has not answered.
        //
        // `RSVP=TRUE` only on a request: an answer is wanted for one of those, and asking for an
        // answer to an answer is how two clients write to each other for ever.
        const partstat = attendee.partstat ?? "NEEDS-ACTION";
        lines.push(
            `ATTENDEE;CN=${escapeParam(attendee.name)};ROLE=REQ-PARTICIPANT;PARTSTAT=${partstat}` +
                `${method === "REQUEST" ? ";RSVP=TRUE" : ""}:mailto:${attendee.address}`
        );
    }
    return lines;
}

/** The `RRULE` and `EXDATE` lines of a component: how it repeats, and which occurrences it skips. */
function repeatLines(fields: EventFields): string[] {
    const lines: string[] = [];
    if (fields.recurrence) {
        lines.push(`RRULE:${fields.recurrence}`);
    }
    for (const exdate of fields.exdates) {
        // One line each rather than a comma-separated list: they may be of different kinds after a
        // round trip through another client, and `VALUE=DATE` is a property of the whole line.
        lines.push(
            isDateOnly(exdate) ? `EXDATE;VALUE=DATE:${compactDay(exdate)}` : `EXDATE:${stampUtc(new Date(exdate))}`
        );
    }
    return lines;
}

/**
 * `PRIORITY` (RFC 5545 §3.8.1.9) to a word: 1–4 is high, 5 is medium, 6–9 is low, and 0 — or anything
 * that is not a number — is "not said". Those are the RFC's own three bands, and they are what Outlook
 * and Thunderbird write when somebody picks "high" in their menus (1) or "low" (9).
 */
export function priorityFromIcs(value: string): Priority {
    const number = Number.parseInt(value.trim(), 10);
    if (!Number.isFinite(number) || number <= 0 || number > 9) {
        return "";
    }
    return number <= 4 ? "high" : number === 5 ? "medium" : "low";
}

/** The inverse, at the centre of each band's usual value: 1, 5, 9. */
function priorityToIcs(priority: Exclude<Priority, "">): number {
    return priority === "high" ? 1 : priority === "medium" ? 5 : 9;
}

/** `YYYYMMDDTHHMMSSZ`. */
function stampUtc(date: Date): string {
    return `${date
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d{3}/, "")}`;
}

/** `YYYY-MM-DD` → `YYYYMMDD`, which is what `VALUE=DATE` wants. */
function compactDay(value: string): string {
    return value.replace(/-/g, "");
}

function escapeText(value: string): string {
    return value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** A parameter value: quoted, because `CN=Krieger, Niklas` would otherwise end the parameter. */
function escapeParam(value: string): string {
    return `"${value.replace(/"/g, "'")}"`;
}

/**
 * Long lines are folded at 75 octets with a leading space on the continuation (RFC 5545 §3.1).
 * Unfolded lines are what strict parsers reject, and a rejected invitation looks to the person who
 * sent it exactly like one that was ignored.
 */
function fold(line: string): string {
    if (line.length <= 75) {
        return line;
    }
    const parts = [line.slice(0, 75)];
    let rest = line.slice(75);
    while (rest.length > 74) {
        parts.push(` ${rest.slice(0, 74)}`);
        rest = rest.slice(74);
    }
    if (rest) {
        parts.push(` ${rest}`);
    }
    return parts.join("\r\n");
}
