import { eq } from "drizzle-orm";
import type { Database } from "../db/index.js";
import { users } from "../db/schema.js";

/**
 * What the model is told about *when* it is.
 *
 * A model has no clock. Without this it answers "what is the date" from its training cutoff, works
 * out "next Tuesday" from a year that is not this one, and drafts "see you tomorrow" into a reply
 * about a meeting that was yesterday — all fluently, which is what makes it worth a line in every
 * prompt.
 *
 * The **person's** wall clock, not the server's. An instance runs in UTC, and "it is 23:10" is a
 * wrong answer at ten past midnight in Berlin on a different day. The zone is the one the person's
 * shell last reported (`UserSettings.timeZone`); before one ever has, the line says the zone is
 * unknown rather than presenting the server's as theirs.
 *
 * Built once per turn, when the prompt is: a turn that parks on an approval for an hour resumes with
 * the time it started at. That is accurate to what the line says ("when this turn began") and does
 * not justify re-writing a system message mid-turn.
 */
export function clockBlock(now: Date, timeZone?: string | null): string {
    const zone = usableTimeZone(timeZone);
    const when = new Intl.DateTimeFormat("en-GB", {
        timeZone: zone ?? "UTC",
        weekday: "long",
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23"
    }).format(now);
    const iso = isoDate(now, zone ?? "UTC");
    if (!zone) {
        return (
            `When this turn began it was ${when} UTC (${iso}). The user's own time zone is not known, so ` +
            "say which zone you mean when a time of day matters."
        );
    }
    return `When this turn began it was ${when} in the user's time zone, ${zone} (${offsetOf(now, zone)}; ${iso}).`;
}

/** The person's zone as their shell reported it, or null when it never has. */
export async function timeZoneOf(db: Database, userId: string): Promise<string | null> {
    const [row] = await db.select({ settings: users.settings }).from(users).where(eq(users.id, userId)).limit(1);
    return usableTimeZone(row?.settings?.timeZone);
}

/** A zone name this runtime can format in, or null. A browser and Node can disagree on the list. */
export function usableTimeZone(timeZone: string | null | undefined): string | null {
    if (!timeZone) {
        return null;
    }
    try {
        new Intl.DateTimeFormat("en", { timeZone });
        return timeZone;
    } catch {
        return null;
    }
}

/** `2026-11-10`, the calendar date in that zone — the form a model is least likely to misread. */
function isoDate(now: Date, zone: string): string {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).formatToParts(now);
    const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
    return `${part("year")}-${part("month")}-${part("day")}`;
}

/** `UTC+01:00`. */
function offsetOf(now: Date, zone: string): string {
    const name = new Intl.DateTimeFormat("en", { timeZone: zone, timeZoneName: "longOffset" })
        .formatToParts(now)
        .find((p) => p.type === "timeZoneName")?.value;
    // "GMT" alone is what longOffset says for a zero offset.
    return !name || name === "GMT" ? "UTC+00:00" : name.replace("GMT", "UTC");
}
