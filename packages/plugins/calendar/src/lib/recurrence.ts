/**
 * `RRULE`: the subset of RFC 5545's recurrence that people actually write, and the expansion of it.
 *
 * No imports and no framework, like `model.ts` beside it, and for the same reason — this is date
 * arithmetic with a dozen edge cases in it (a monthly meeting on the 31st, the last Friday, a weekly
 * one that crosses a daylight-saving boundary) and every one of them has to be pinned by a test that
 * hands in its own "now".
 *
 * **The subset, stated.** `FREQ` daily, weekly, monthly and yearly; `INTERVAL`; `BYDAY` with an
 * ordinal prefix (`-1FR`, `3TH`); `BYMONTHDAY`; `BYMONTH`; `COUNT`; `UNTIL`; `WKST`. Everything else
 * an incoming invitation carries — `BYSETPOS`, `BYYEARDAY`, `BYWEEKNO`, `BYHOUR` — is **kept
 * verbatim** and ignored when expanding, so a rule we cannot draw is still a rule we hand back
 * unchanged to the next client. Losing it on a round trip would be worse than drawing it roughly.
 */

export type Freq = "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";

/** `MO`…`SU`, in iCalendar's own order: the week starts on Monday there, whatever `WKST` says. */
export const weekdayCodes = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;

export interface Recurrence {
    freq: Freq;
    /** Every `interval`th day/week/month/year. One unless the rule says otherwise. */
    interval: number;
    /** `BYDAY`, as written: `MO`, or `-1FR` for "the last Friday". Empty means "whatever the start is". */
    byDay: string[];
    byMonthDay: number[];
    /** 1–12. Only meaningful for `YEARLY`, where it is what "every June" is made of. */
    byMonth: number[];
    /** How many occurrences in total, counting the first. Mutually exclusive with {@link until}. */
    count?: number;
    /** The last moment an occurrence may begin: an ISO instant, or `YYYY-MM-DD` for a date-only rule. */
    until?: string;
    /** Parts this expansion does not understand, kept so that writing the rule back loses nothing. */
    unknown: string[];
}

/** How many candidate periods one expansion will walk before giving up. */
const maxPeriods = 20_000;
/** And how many occurrences it will hand back, whatever the window asked for. */
const maxOccurrences = 2_000;

/**
 * Reads an `RRULE` value — the part after the colon — or nothing when it is not one.
 *
 * Tolerant on purpose: this is fed by other people's calendar clients. A rule with a `FREQ` it does
 * not know (`SECONDLY`, and the two nobody has ever sent) is *not* a rule this can expand, so it
 * answers with nothing rather than pretending it is daily.
 */
export function parseRule(text: string): Recurrence | undefined {
    const rule: Recurrence = { freq: "WEEKLY", interval: 1, byDay: [], byMonthDay: [], byMonth: [], unknown: [] };
    let freq: Freq | undefined;
    for (const part of text.split(";")) {
        const equals = part.indexOf("=");
        if (equals < 0) {
            continue;
        }
        const key = part.slice(0, equals).trim().toUpperCase();
        const value = part.slice(equals + 1).trim();
        if (key === "FREQ") {
            const upper = value.toUpperCase();
            if (upper === "DAILY" || upper === "WEEKLY" || upper === "MONTHLY" || upper === "YEARLY") {
                freq = upper;
            }
        } else {
            readPart(rule, key, value);
        }
    }
    if (!freq) {
        return undefined;
    }
    return { ...rule, freq };
}

/** Puts one `KEY=value` part of a rule other than `FREQ` into `rule`; a key it does not know goes to `unknown`. */
function readPart(rule: Recurrence, key: string, value: string): void {
    switch (key) {
        case "INTERVAL": {
            const interval = Number.parseInt(value, 10);
            if (Number.isFinite(interval) && interval > 0) {
                rule.interval = interval;
            }
            break;
        }
        case "BYDAY":
            rule.byDay = value
                .split(",")
                .map((entry) => entry.trim().toUpperCase())
                .filter((entry) => /^[+-]?\d{0,2}(MO|TU|WE|TH|FR|SA|SU)$/.test(entry));
            break;
        case "BYMONTHDAY":
            rule.byMonthDay = numbers(value).filter((day) => day !== 0 && day >= -31 && day <= 31);
            break;
        case "BYMONTH":
            rule.byMonth = numbers(value).filter((month) => month >= 1 && month <= 12);
            break;
        case "COUNT": {
            const count = Number.parseInt(value, 10);
            if (Number.isFinite(count) && count > 0) {
                rule.count = count;
            }
            break;
        }
        case "UNTIL":
            rule.until = readUntil(value);
            break;
        case "WKST":
            // Read and dropped: it only changes which week a `BYWEEKNO` falls in, and this does
            // not expand `BYWEEKNO`. Kept out of `unknown` so it does not travel back out either.
            break;
        default:
            rule.unknown.push(`${key}=${value}`);
            break;
    }
}

/** The rule as iCalendar writes it. Round-trips whatever `parseRule` did not understand. */
export function writeRule(rule: Recurrence): string {
    const parts = [`FREQ=${rule.freq}`];
    if (rule.interval > 1) {
        parts.push(`INTERVAL=${rule.interval}`);
    }
    if (rule.byDay.length > 0) {
        parts.push(`BYDAY=${rule.byDay.join(",")}`);
    }
    if (rule.byMonthDay.length > 0) {
        parts.push(`BYMONTHDAY=${rule.byMonthDay.join(",")}`);
    }
    if (rule.byMonth.length > 0) {
        parts.push(`BYMONTH=${rule.byMonth.join(",")}`);
    }
    if (rule.count !== undefined) {
        parts.push(`COUNT=${rule.count}`);
    }
    if (rule.until) {
        parts.push(`UNTIL=${writeUntil(rule.until)}`);
    }
    parts.push(...rule.unknown);
    return parts.join(";");
}

/**
 * Every occurrence that **begins** inside `[from, to)`, as local `Date`s, first one first.
 *
 * The event's own `start` is the seed: the time of day, and the day-of-month or weekday a rule with
 * no `BYDAY`/`BYMONTHDAY` repeats on. The first occurrence is the start itself, which is what every
 * calendar means by "repeats weekly" — the rule does not describe events *after* the first one, it
 * describes the set the first one belongs to.
 *
 * Bounded twice: {@link maxPeriods} candidate periods walked, {@link maxOccurrences} handed back. A
 * rule that would produce more is a rule whose calendar nobody is reading.
 */
export function expand(rule: Recurrence, start: Date, from: Date, to: Date): Date[] {
    if (Number.isNaN(start.getTime())) {
        return [];
    }
    const until = rule.until ? untilInstant(rule.until) : undefined;
    const found: Date[] = [];
    /** Counts every occurrence from the beginning, because that is what `COUNT` counts. */
    let seen = 0;

    // Where to start walking. With no `COUNT` the periods before the window can be skipped by
    // arithmetic rather than by iteration — which is the difference between drawing one week of a
    // standup that started in 2019 and walking two thousand days to get there.
    let anchor = periodStart(start, rule.freq);
    if (rule.count === undefined) {
        const skip = periodsBefore(anchor, from, rule.freq, rule.interval);
        if (skip > 0) {
            anchor = advance(anchor, rule.freq, skip * rule.interval);
            seen = -1; // Unknown, and unused: `COUNT` is absent, so nothing consults it.
        }
    }

    for (let period = 0; period < maxPeriods; period += 1) {
        if (found.length >= maxOccurrences) {
            break;
        }
        const candidates = daysIn(anchor, rule, start);
        let past = candidates.length > 0;
        for (const candidate of candidates) {
            if (candidate.getTime() < start.getTime()) {
                continue;
            }
            if (until !== undefined && candidate.getTime() > until) {
                return found;
            }
            if (seen >= 0) {
                seen += 1;
                if (rule.count !== undefined && seen > rule.count) {
                    return found;
                }
            }
            if (candidate.getTime() >= to.getTime()) {
                past = true;
                continue;
            }
            past = false;
            if (candidate.getTime() >= from.getTime()) {
                found.push(candidate);
            }
        }
        // Every candidate in this period was already past the window, and periods only move forward.
        if (past && anchor.getTime() >= to.getTime()) {
            return found;
        }
        anchor = advance(anchor, rule.freq, rule.interval);
    }
    return found;
}

/** A sentence for the repeat control and for `toText`: "Every 2 weeks on Tue, Thu, until 3 Sep 2026". */
export function describeRule(rule: Recurrence, locale: string, start: Date): string {
    const unit = { DAILY: "day", WEEKLY: "week", MONTHLY: "month", YEARLY: "year" }[rule.freq];
    const every = rule.interval === 1 ? `Every ${unit}` : `Every ${rule.interval} ${unit}s`;
    const parts = [every];

    if (rule.freq === "WEEKLY" && rule.byDay.length > 0) {
        parts.push(`on ${rule.byDay.map((day) => weekdayName(day, locale)).join(", ")}`);
    }
    if (rule.freq === "MONTHLY") {
        const ordinal = rule.byDay[0] ? ordinalDay(rule.byDay[0], locale) : "";
        if (ordinal) {
            parts.push(`on the ${ordinal}`);
        } else if (rule.byMonthDay.length > 0) {
            parts.push(`on day ${rule.byMonthDay.join(", ")}`);
        }
    }
    if (rule.count !== undefined) {
        parts.push(`${rule.count} times`);
    } else if (rule.until) {
        parts.push(`until ${formatUntil(rule.until, locale)}`);
    }
    // The start is what a rule with no `BYDAY` repeats on, so a description that never mentions it
    // is a description of a different rule.
    if (rule.freq === "WEEKLY" && rule.byDay.length === 0) {
        parts.splice(1, 0, `on ${weekdayName(weekdayCodes[(start.getDay() + 6) % 7]!, locale)}`);
    }
    return parts.join(" ");
}

/** The weekday of a `Date` as iCalendar codes it. */
export function codeOf(date: Date): string {
    return weekdayCodes[(date.getDay() + 6) % 7]!;
}

// --- the walk -------------------------------------------------------------------------------------

/** The first moment of the period a date falls in — the day, the Monday of its week, the 1st, Jan 1. */
function periodStart(date: Date, freq: Freq): Date {
    const at = new Date(date);
    switch (freq) {
        case "DAILY":
            return at;
        case "WEEKLY": {
            const back = (at.getDay() + 6) % 7;
            const monday = new Date(at);
            monday.setDate(monday.getDate() - back);
            return monday;
        }
        case "MONTHLY": {
            const first = new Date(at);
            first.setDate(1);
            return first;
        }
        case "YEARLY": {
            const first = new Date(at);
            first.setMonth(0, 1);
            return first;
        }
    }
}

function advance(anchor: Date, freq: Freq, steps: number): Date {
    const next = new Date(anchor);
    switch (freq) {
        case "DAILY":
            next.setDate(next.getDate() + steps);
            return next;
        case "WEEKLY":
            next.setDate(next.getDate() + 7 * steps);
            return next;
        case "MONTHLY":
            // On the 1st by construction, so this cannot slide from the 31st into the following month.
            next.setMonth(next.getMonth() + steps);
            return next;
        case "YEARLY":
            next.setFullYear(next.getFullYear() + steps);
            return next;
    }
}

/** How many whole intervals of `freq` fit between the anchor and `from`. Never negative. */
function periodsBefore(anchor: Date, from: Date, freq: Freq, interval: number): number {
    if (from.getTime() <= anchor.getTime()) {
        return 0;
    }
    const day = 24 * 60 * 60 * 1000;
    switch (freq) {
        case "DAILY":
            return Math.floor((from.getTime() - anchor.getTime()) / day / interval);
        case "WEEKLY":
            return Math.floor((from.getTime() - anchor.getTime()) / (7 * day) / interval);
        case "MONTHLY": {
            const months = (from.getFullYear() - anchor.getFullYear()) * 12 + (from.getMonth() - anchor.getMonth()) - 1;
            return Math.max(0, Math.floor(months / interval));
        }
        case "YEARLY":
            return Math.max(0, Math.floor((from.getFullYear() - anchor.getFullYear() - 1) / interval));
    }
}

/**
 * The occurrence starts inside one period, at the seed's time of day.
 *
 * This is where `BYDAY` and `BYMONTHDAY` are read; with neither, the period contributes the day the
 * event started on — the same weekday for a weekly rule, the same day-of-month for a monthly one.
 */
function daysIn(anchor: Date, rule: Recurrence, seed: Date): Date[] {
    // Rolling over is *wanted* here: the Thursday of the week beginning Monday 31 August is
    // 3 September, and `new Date(2026, 7, 34)` is exactly that. The one place rolling over would be
    // wrong — "the 31st" in a month that has thirty days — is `monthDays`, which filters instead.
    const at = (year: number, month: number, day: number): Date =>
        new Date(year, month, day, seed.getHours(), seed.getMinutes(), seed.getSeconds(), 0);

    switch (rule.freq) {
        case "DAILY":
            return [at(anchor.getFullYear(), anchor.getMonth(), anchor.getDate())];
        case "WEEKLY": {
            const days = rule.byDay.length > 0 ? rule.byDay : [codeOf(seed)];
            return days
                .map((code) => weekdayCodes.indexOf(code.slice(-2) as (typeof weekdayCodes)[number]))
                .filter((index) => index >= 0)
                .sort((left, right) => left - right)
                .map((index) => at(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + index));
        }
        case "MONTHLY":
            return monthDays(anchor.getFullYear(), anchor.getMonth(), rule, seed, at);
        case "YEARLY": {
            const months = rule.byMonth.length > 0 ? rule.byMonth.map((month) => month - 1) : [seed.getMonth()];
            return months
                .flatMap((month) => monthDays(anchor.getFullYear(), month, rule, seed, at))
                .sort((left, right) => left.getTime() - right.getTime());
        }
    }
}

function monthDays(
    year: number,
    month: number,
    rule: Recurrence,
    seed: Date,
    at: (year: number, month: number, day: number) => Date
): Date[] {
    const lastDay = new Date(year, month + 1, 0).getDate();
    if (rule.byDay.some((entry) => /^[+-]?\d/.test(entry))) {
        // "The third Thursday", "the last Friday" — an ordinal weekday rather than a date.
        return rule.byDay
            .map((entry) => nthWeekday(year, month, entry, seed))
            .filter((date): date is Date => date !== undefined)
            .sort((left, right) => left.getTime() - right.getTime());
    }
    const days = rule.byMonthDay.length > 0 ? rule.byMonthDay : [seed.getDate()];
    return days
        .map((day) => (day < 0 ? lastDay + day + 1 : day))
        .filter((day) => day >= 1 && day <= lastDay)
        .sort((left, right) => left - right)
        .map((day) => at(year, month, day));
}

/** `3TH` → the third Thursday of that month; `-1FR` → the last Friday. Undefined when there is none. */
function nthWeekday(year: number, month: number, entry: string, seed: Date): Date | undefined {
    const match = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/.exec(entry);
    if (!match) {
        return undefined;
    }
    const ordinal = match[1] ? Number.parseInt(match[1], 10) : 1;
    const wanted = weekdayCodes.indexOf(match[2] as (typeof weekdayCodes)[number]);
    const dates: Date[] = [];
    const lastDay = new Date(year, month + 1, 0).getDate();
    for (let day = 1; day <= lastDay; day += 1) {
        const date = new Date(year, month, day, seed.getHours(), seed.getMinutes(), seed.getSeconds(), 0);
        if ((date.getDay() + 6) % 7 === wanted) {
            dates.push(date);
        }
    }
    return ordinal < 0 ? dates[dates.length + ordinal] : dates[ordinal - 1];
}

// --- values ---------------------------------------------------------------------------------------

function numbers(value: string): number[] {
    return value
        .split(",")
        .map((entry) => Number.parseInt(entry.trim(), 10))
        .filter((entry) => Number.isFinite(entry));
}

/** `UNTIL` is `YYYYMMDD` or `YYYYMMDDTHHMMSSZ`. Stored here in the shape `EventFields` uses. */
function readUntil(value: string): string | undefined {
    const date = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
    if (date) {
        return `${date[1]}-${date[2]}-${date[3]}`;
    }
    const stamp = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
    if (!stamp) {
        return undefined;
    }
    const [, year, month, day, hour, minute, second, utc] = stamp;
    const instant = utc
        ? new Date(Date.UTC(+year!, +month! - 1, +day!, +hour!, +minute!, +second!))
        : new Date(+year!, +month! - 1, +day!, +hour!, +minute!, +second!);
    return Number.isNaN(instant.getTime()) ? undefined : instant.toISOString();
}

function writeUntil(value: string): string {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return value.replace(/-/g, "");
    }
    const at = new Date(value);
    return Number.isNaN(at.getTime())
        ? value
        : at
              .toISOString()
              .replace(/[-:]/g, "")
              .replace(/\.\d{3}/, "");
}

/** The last moment an occurrence may begin. A date-only `UNTIL` includes the whole of that day. */
function untilInstant(value: string): number {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        const [year, month, day] = value.split("-").map(Number);
        return new Date(year!, (month ?? 1) - 1, day ?? 1, 23, 59, 59, 999).getTime();
    }
    const at = new Date(value).getTime();
    return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at;
}

function formatUntil(value: string, locale: string): string {
    const at = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00`) : new Date(value);
    return Number.isNaN(at.getTime()) ? value : new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(at);
}

function weekdayName(code: string, locale: string): string {
    const index = weekdayCodes.indexOf(code.slice(-2) as (typeof weekdayCodes)[number]);
    if (index < 0) {
        return code;
    }
    // 5 January 1970 was a Monday, which makes it the cheapest way to name a weekday in a locale.
    return new Intl.DateTimeFormat(locale, { weekday: "short" }).format(new Date(1970, 0, 5 + index));
}

function ordinalDay(entry: string, locale: string): string {
    const match = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/.exec(entry);
    if (!match?.[1]) {
        return "";
    }
    const ordinal = Number.parseInt(match[1], 10);
    const names = ["first", "second", "third", "fourth", "fifth"];
    const name = ordinal < 0 ? "last" : (names[ordinal - 1] ?? `${ordinal}th`);
    return `${name} ${weekdayName(match[2]!, locale)}`;
}
