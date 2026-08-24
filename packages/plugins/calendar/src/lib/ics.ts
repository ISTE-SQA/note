import { addDays, emptyFields, formatDay, isDateOnly, type EventFields } from "./model.js";

/**
 * Reading an invitation: iCalendar text, and — when there is none — a date written in a sentence.
 *
 * This is the half of §7.6's "an invite/date detected in a mail creates a calendar entry" that knows
 * what an invitation looks like. It lives in the calendar plugin rather than in mail because mail
 * does not know what an event is, and because the next caller (a document, a chat message) will want
 * exactly the same reading of exactly the same formats.
 *
 * **What it deliberately does not do:** time zones. `DTSTART;TZID=Europe/Berlin:20260820T140000` is
 * read as 14:00 *local*, which is right for the overwhelmingly common case (the invitation and the
 * person reading it are in the same zone) and wrong by an hour or two when it is not. Doing better
 * means shipping a zone database into a plugin bundle, and the honest first version says so here and
 * shows the parsed time in the editor before anything is saved.
 */

export interface ParsedEvent {
    title: string;
    fields: EventFields;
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
 * Every `VEVENT` in an iCalendar document, in the order they appear.
 *
 * Returns an empty array rather than throwing on anything malformed: this is fed by mail, which is
 * fed by the internet, and a calendar button that explodes on a broken attachment is worse than one
 * that quietly finds nothing.
 */
export function parseIcs(text: string): ParsedEvent[] {
    const events: ParsedEvent[] = [];
    let current: Partial<ParsedEvent> & { fields: EventFields } = { fields: { ...emptyFields } };
    let inEvent = false;

    for (const line of unfold(text)) {
        if (line.name === "BEGIN" && line.value.toUpperCase() === "VEVENT") {
            inEvent = true;
            current = { fields: { ...emptyFields } };
            continue;
        }
        if (line.name === "END" && line.value.toUpperCase() === "VEVENT") {
            if (inEvent && current.fields.start) {
                events.push({ title: current.title?.trim() || "Event", fields: finish(current.fields) });
            }
            inEvent = false;
            continue;
        }
        if (!inEvent) {
            continue;
        }

        switch (line.name) {
            case "SUMMARY":
                current.title = unescapeText(line.value);
                break;
            case "LOCATION":
                current.fields.location = unescapeText(line.value);
                break;
            case "DESCRIPTION":
                current.fields.notes = unescapeText(line.value);
                break;
            case "DTSTART": {
                const parsed = parseStamp(line);
                if (parsed) {
                    current.fields.start = parsed.value;
                    current.fields.allDay = parsed.dateOnly;
                }
                break;
            }
            case "DTEND": {
                const parsed = parseStamp(line);
                if (parsed) {
                    // ICS ends the day *after* an all-day event; this model stores the last day.
                    current.fields.end = parsed.dateOnly
                        ? formatDay(addDays(new Date(`${parsed.value}T00:00:00`), -1))
                        : parsed.value;
                }
                break;
            }
            default:
                break;
        }
    }
    return events;
}

function finish(fields: EventFields): EventFields {
    return { ...fields, end: fields.end || fields.start };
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
    const instant = utc
        ? new Date(Date.UTC(+year, +month - 1, +day, +hour, +minute, +second))
        : // No TZID handling: a floating or zoned time is read as local. See the file comment.
          new Date(+year, +month - 1, +day, +hour, +minute, +second);
    return Number.isNaN(instant.getTime()) ? undefined : { value: instant.toISOString(), dateOnly: false };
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
 * The invitation half of §7.9: this event as iCalendar, `METHOD:REQUEST` (RFC 5546).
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
    attendees?: { name: string; address: string }[];
    /** Stamped by the caller, so this stays a pure function and a test can pin it. */
    now: Date;
}): string {
    const { fields } = input;
    const lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Note//Calendar//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:REQUEST",
        "BEGIN:VEVENT",
        `UID:${escapeText(input.uid)}`,
        `DTSTAMP:${stampUtc(input.now)}`,
        `SUMMARY:${escapeText(input.title)}`
    ];

    if (fields.allDay || isDateOnly(fields.start)) {
        // `DTEND` is exclusive in iCalendar and inclusive in this plugin (see `EventFields.end`), so
        // the last day goes out as the day after it. The parser undoes this on the way back in.
        lines.push(`DTSTART;VALUE=DATE:${compactDay(fields.start)}`);
        lines.push(`DTEND;VALUE=DATE:${compactDay(formatDay(addDays(localMidnightOf(fields.end), 1)))}`);
    } else {
        lines.push(`DTSTART:${stampUtc(new Date(fields.start))}`);
        lines.push(`DTEND:${stampUtc(new Date(fields.end))}`);
    }

    if (fields.location) {
        lines.push(`LOCATION:${escapeText(fields.location)}`);
    }
    if (input.description) {
        lines.push(`DESCRIPTION:${escapeText(input.description)}`);
    }
    if (input.organizer?.address) {
        lines.push(`ORGANIZER;CN=${escapeParam(input.organizer.name)}:mailto:${input.organizer.address}`);
    }
    for (const attendee of input.attendees ?? []) {
        // `RSVP=TRUE` because this is a request and an answer is wanted; `NEEDS-ACTION` because
        // nobody has answered yet and saying anything else here would be inventing a reply.
        lines.push(
            `ATTENDEE;CN=${escapeParam(attendee.name)};ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:` +
                `mailto:${attendee.address}`
        );
    }
    lines.push("END:VEVENT", "END:VCALENDAR");
    return lines.map(fold).join("\r\n") + "\r\n";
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

function localMidnightOf(day: string): Date {
    const [year, month, date] = day.split("-").map(Number);
    return new Date(year, (month ?? 1) - 1, date ?? 1);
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
