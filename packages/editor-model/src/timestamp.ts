import { format } from "date-fns/format";
import { intlFormatDistance } from "date-fns/intlFormatDistance";

/**
 * `<t:1758441600:R>` — a moment in time, drawn in the reader's own clock.
 *
 * The syntax is RocketChat's (and Discord's before it), and so is everything about it, on purpose:
 * a chat composer here is a RocketChat composer, so what renders in one place has to render the same
 * way in the other, and a message that comes back through the mirror is already in this dialect.
 *
 * - **What parses** is `@rocket.chat/message-parser`'s grammar (`TimestampRules`): a ten-digit Unix
 *   time in seconds, an ISO date-time with or without milliseconds and with an optional `±HH:MM`
 *   offset, or a bare `HH:MM[:SS][±HH:MM]` meaning that time today. No `Z` — RocketChat does not read
 *   one, and a timestamp that only works on this side of the mirror is worse than none.
 * - **What it looks like** is `@rocket.chat/gazzodown`'s `Timestamp`: the same date-fns patterns per
 *   format letter, and `intlFormatDistance` for `R`. The format letter is optional and defaults to `t`.
 * - **An escaped one**, `\<t:…>`, is text. Markdown's `\<` escape already does that; nothing here
 *   needs to.
 */

export type TimestampFormat = "t" | "T" | "d" | "D" | "f" | "F" | "R";

export const TIMESTAMP_FORMATS: readonly TimestampFormat[] = ["t", "T", "d", "D", "f", "F", "R"];

/** What each letter is called, for a menu. RocketChat's own labels (`timestamps.*` in its i18n). */
export const TIMESTAMP_FORMAT_LABELS: Readonly<Record<TimestampFormat, string>> = {
    t: "Short time",
    T: "Long time",
    d: "Short date",
    D: "Long date",
    f: "Full date and time",
    F: "Full date and time (long)",
    R: "Relative time"
};

/** The date-fns pattern for each absolute format — `TIMESTAMP_FORMATS` in RocketChat's client. */
const PATTERNS: Readonly<Record<Exclude<TimestampFormat, "R">, string>> = {
    t: "p",
    T: "pp",
    d: "P",
    D: "Pp",
    f: "PPPP p",
    F: "PPPP pp"
};

export interface TimestampMatch {
    /** Offset just past the closing `>`, relative to the string that was matched. */
    to: number;
    /** Milliseconds since the epoch, whole seconds — RocketChat keeps no more. */
    time: number;
    format: TimestampFormat;
}

/** The longest form: `<t:2026-09-21T15:00:00.000+02:00:F>`. */
export const TIMESTAMP_LIMIT = 40;

const TIMESTAMP =
    /^<t:(\d{10}|(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?([+-]\d{2}:\d{2})?|(\d{2}):(\d{2})(?::(\d{2}))?([+-]\d{2}:\d{2})?)(?::([tTdDfFR]))?>/;

/**
 * Recognises a timestamp at `pos`. Shared by the inline parser and everything that reads one back, so
 * a string that decodes is by construction a string the document parser sees as a timestamp.
 *
 * `now` only matters for the bare-time form, which RocketChat reads as today — today in UTC, because
 * it takes the date from `toISOString()`; copied rather than corrected, so both sides agree on the day.
 */
export function matchTimestamp(text: string, pos = 0, now: Date = new Date()): TimestampMatch | null {
    const match = TIMESTAMP.exec(text.slice(pos, pos + TIMESTAMP_LIMIT));
    if (!match) {
        return null;
    }
    const [whole, value = "", year, month, day, hours, minutes, seconds, millis, zone] = match;
    const [, , , , , , , , , , bareHours, bareMinutes, bareSeconds, bareZone, letter] = match;
    let time: number;
    if (/^\d{10}$/.test(value)) {
        time = Number(value) * 1000;
    } else if (year !== undefined) {
        time = new Date(
            `${year}-${month}-${day}T${hours}:${minutes}:${seconds}.${millis ?? "000"}${zone ?? ""}`
        ).getTime();
    } else {
        const today = now.toISOString().split("T")[0];
        time = new Date(`${today}T${bareHours}:${bareMinutes}:${bareSeconds ?? "00"}${bareZone ?? ""}`).getTime();
    }
    // `2026-13-45T…` matches the shape and is no moment at all. RocketChat renders it as an error
    // boundary's fallback; text is the kinder answer.
    if (Number.isNaN(time)) {
        return null;
    }
    return { to: pos + whole.length, time: Math.floor(time / 1000) * 1000, format: (letter ?? "t") as TimestampFormat };
}

/**
 * The words a timestamp shows. `now` is only read by `R`.
 *
 * `locale` only reaches `R` as well, which is RocketChat's behaviour: its absolute formats call
 * date-fns with no locale and are therefore always American English, and only the relative one is
 * handed the reader's language. Left undefined it is the browser's.
 */
export function formatTimestamp(
    time: number,
    form: TimestampFormat,
    now: number = Date.now(),
    locale?: string
): string {
    if (form === "R") {
        return intlFormatDistance(time, now, locale ? { locale } : {});
    }
    return format(time, PATTERNS[form]);
}

/**
 * The markup for a moment, as RocketChat's own picker writes it (`generateTimestampMarkup` over
 * `dateToISOString(date, "local")`): an ISO string in UTC with the `Z` spelled `+00:00`, which its
 * grammar reads and a person can still read too.
 */
export function timestampMarkup(time: number, form: TimestampFormat): string {
    return `<t:${new Date(time).toISOString().replace("Z", "+00:00")}:${form}>`;
}

/**
 * How long a relative timestamp can be left before its words are wrong — gazzodown's `getTimeToRefresh`,
 * with the one fix that it looks at the distance in both directions (theirs only at the future).
 */
export function relativeRefreshMs(time: number, now: number = Date.now()): number {
    const distance = Math.abs(time - now);
    if (distance < 60_000) {
        return 1000;
    }
    if (distance < 3_600_000) {
        return 30_000;
    }
    if (distance < 86_400_000) {
        return 300_000;
    }
    return 3_600_000;
}
