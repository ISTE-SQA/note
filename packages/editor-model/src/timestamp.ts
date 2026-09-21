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
 * - **What it looks like** is the platform's, not RocketChat's. gazzodown draws the absolute formats
 *   with date-fns and no locale, which is American English whatever the reader's clock says; every
 *   other date here is `Intl` with the *default* locale, which the shell points at the system's region
 *   and 12/24-hour setting (`packages/client/src/lib/system-clock.ts`). A timestamp that said "3:00 PM"
 *   beside a calendar saying "15:00" would be the one date on screen ignoring the setting, so each
 *   letter keeps RocketChat's shape (`STYLES`) and takes the platform's spelling. `R` is date-fns'
 *   `intlFormatDistance`, as in gazzodown, which is `Intl.RelativeTimeFormat` underneath and so also
 *   speaks the default locale. The format letter is optional and defaults to `t`.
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

/**
 * What each absolute format asks `Intl` for — RocketChat's date-fns patterns (`p`, `pp`, `P`, `Pp`,
 * `PPPP p`, `PPPP pp`) translated into the styles they correspond to, so that the *shape* of each
 * letter is RocketChat's and the *spelling* is ours.
 */
const STYLES: Readonly<Record<Exclude<TimestampFormat, "R">, Intl.DateTimeFormatOptions>> = {
    t: { timeStyle: "short" },
    T: { timeStyle: "medium" },
    d: { dateStyle: "short" },
    D: { dateStyle: "short", timeStyle: "short" },
    f: { dateStyle: "full", timeStyle: "short" },
    F: { dateStyle: "full", timeStyle: "medium" }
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
 * `locale` is for tests. Everything else leaves it undefined, which is the whole point: the default is
 * what the shell has set to the system's clock. The formatter is built per call rather than once at
 * import, because this module can be loaded before the shell installs that default.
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
    return new Intl.DateTimeFormat(locale, STYLES[form]).format(time);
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
