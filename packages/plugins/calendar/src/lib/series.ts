import {
    addDays,
    endsAt,
    formatDay,
    formatWhen,
    isDateOnly,
    localMidnightOf,
    occurrenceKey,
    occurrenceStamp,
    startsAt,
    type EventFields,
    type Invitee
} from "./model.js";
import { expand, parseRule, writeRule } from "./recurrence.js";

/**
 * One occurrence of a series, changed — iCalendar's `RECURRENCE-ID` — and the two shapes that gesture
 * comes in (ADR 0119).
 *
 * No imports beyond `model.ts` and `recurrence.ts`, and nothing about containers: everything here is
 * fields in and fields out, so the arithmetic that decides what a split does to a `COUNT` is pinned
 * by a test rather than discovered in a browser six months from now with somebody's meeting series in
 * it. The container work — making the child, moving the exceptions, opening the result — is in
 * `CalendarView.vue`, and it is thin because of this file.
 *
 * **The two shapes.**
 *
 * - **This one.** A second event that replaces one occurrence, filed *under* the series. The series
 *   keeps its rule and never learns that the occurrence moved; the expansion skips the date because
 *   an override for it exists, which is not the same as an `EXDATE` and must not become one — see
 *   {@link occurrencesIn}'s `except`.
 * - **This and everything after it.** A *split*: the series is stopped just before the occurrence, a
 *   second series begins at it, and the exceptions that fall after the seam move across. This is what
 *   every other calendar does with the same gesture, and the reason it is a new series rather than a
 *   flag is that a rule has one shape — a meeting that is weekly until March and fortnightly after it
 *   is two meetings, and pretending otherwise is a second rule language nobody else can read.
 */

/** Whether these fields are one changed occurrence of a series rather than an event in their own right. */
export function isOverride(fields: EventFields): boolean {
    return fields.recurrenceId !== "";
}

/**
 * The fields a new override starts life with: this occurrence, detached from the rule that made it.
 *
 * **The guest list comes across and the correspondence does not.** Who is invited is a fact about the
 * meeting, and the people invited to the series are invited to this occurrence of it. What went out
 * to them is a fact about a *message*, and no message about this occurrence has been sent — so
 * `sentAt` is cleared and the event screen offers to invite them, which is the iMIP flow that
 * actually patches the occurrence in their calendar. Their answer to the series is kept: somebody who
 * accepted the standup has not un-accepted it by having one of them moved.
 */
export function overrideFields(input: {
    series: EventFields;
    /** The occurrence as {@link occurrenceOf} computed it — its own start and end, no rule. */
    occurrence: EventFields;
    /** The identity every other client matches by: the series' `UID`, or its container id when it has none. */
    seriesUid: string;
}): EventFields {
    const { series, occurrence } = input;
    return {
        ...occurrence,
        recurrence: "",
        exdates: [],
        recurrenceId: occurrenceStamp(startsAt(occurrence), series.allDay),
        uid: input.seriesUid,
        invitees: series.invitees.map(unsent),
        // Nothing has been sent about this occurrence, so nothing is stale about it either. The first
        // send stamps `sentAt`, and a change after that raises the update bar exactly as it does for
        // any other event.
        changedAt: ""
    };
}

/** What a split writes: two series where there was one, and the exceptions that change hands. */
export interface SplitPlan {
    /** The original, stopped before the seam. */
    master: EventFields;
    /** The new series, beginning at the seam. Its `uid` is empty — its container id will be it. */
    tail: EventFields;
    /**
     * `recurrenceId`s of the overrides that now belong to `tail`.
     *
     * They keep their stamps: a `RECURRENCE-ID` is an absolute moment, and the moment an exception
     * replaces does not change because the rule that produces it is now written down somewhere else.
     */
    moved: string[];
}

/**
 * "Change this and everything after it", as arithmetic.
 *
 * `at` is the occurrence's **original** start — the seam. Everything strictly before it stays with
 * the master; the occurrence itself and everything after belong to the tail.
 *
 * Answers `undefined` for the two cases where a split is not what the caller means:
 *
 * - **A rule this cannot expand.** Splitting means writing a stopping condition into a rule, and a
 *   rule kept verbatim because we do not understand it is not one to start editing.
 * - **A seam at or before the first occurrence.** Nothing would be left in the master, so this is not
 *   a split at all — it is an edit of the whole series, which the caller offers by other means.
 */
export function splitPlan(input: {
    series: EventFields;
    /** The occurrence at the seam, as {@link occurrenceOf} computed it. */
    occurrence: EventFields;
    at: Date;
    /** The `recurrenceId` of every override the series has, so the ones after the seam can move. */
    overrides: readonly string[];
    now: Date;
}): SplitPlan | undefined {
    const { series, occurrence, at } = input;
    const rule = parseRule(series.recurrence);
    if (!rule) {
        return undefined;
    }
    const seed = startsAt(series);
    if (!Number.isFinite(seed.getTime()) || at.getTime() <= seed.getTime()) {
        return undefined;
    }

    /*
     * `COUNT` and `UNTIL` are the same fact written two ways, and a split has to keep whichever the
     * rule already used. Rewriting a `COUNT` as an `UNTIL` would be arithmetic nobody asked for, and
     * it changes what happens when somebody later edits the time of day: a count survives that and a
     * date does not.
     *
     * The occurrences before the seam are counted raw — `EXDATE`s and overrides included — because
     * that is what `COUNT` counts (RFC 5545 §3.3.10: it counts what the rule produces, and the
     * exception lists are applied afterwards).
     */
    const before = rule.count === undefined ? 0 : expand(rule, seed, seed, at).length;
    if (rule.count !== undefined && before < 1) {
        return undefined;
    }

    const masterRule =
        rule.count === undefined
            ? { ...rule, until: lastMomentBefore(at, series.allDay) }
            : { ...rule, count: before };
    const tailRule = rule.count === undefined ? rule : { ...rule, count: Math.max(rule.count - before, 1) };

    /*
     * Which side of the seam a stamp falls, **as a moment** rather than as a string.
     *
     * The stamps in `exdates` are whatever the client that wrote them used — a bare day, a floating
     * time, an instant — and comparing two of those as text puts `2026-08-20` before
     * `2026-08-20T09:00`, which is right by accident and wrong the moment somebody's client writes a
     * zoned form. `occurrenceKey` is the *equality* rule and this is the *ordering* one; they are
     * different questions and were worth writing down as two.
     */
    const seam = momentOf(occurrenceStamp(at, series.allDay));
    const keeps = (stamp: string): boolean => momentOf(stamp) < seam;

    return {
        master: {
            ...series,
            recurrence: writeRule(masterRule),
            exdates: series.exdates.filter(keeps),
            // The series now ends earlier than the people holding it believe, which is a change to the
            // appointment and not to a message about it (ADR 0080).
            changedAt: input.now.toISOString()
        },
        tail: {
            ...occurrence,
            recurrence: writeRule(tailRule),
            exdates: series.exdates.filter((stamp) => !keeps(stamp)),
            recurrenceId: "",
            /*
             * **A new meeting, and it says so.** The tail has its own `UID` — its container id, filled
             * in by `writeIcs` the way every event of ours does — because the alternative is two
             * series claiming one identity, and every client on the other end would treat the second
             * one as an update that supersedes the first. That is the whole series replaced by half of
             * it, in everybody's calendar.
             */
            uid: "",
            sequence: 0,
            invitees: series.invitees.map(unsent),
            changedAt: input.now.toISOString()
        },
        moved: input.overrides.filter((stamp) => !keeps(stamp))
    };
}

/**
 * The last moment `UNTIL` may name for a series that stops before `at`.
 *
 * `UNTIL` is **inclusive** (RFC 5545 §3.3.10), so it is the day before for an all-day series and a
 * second before for a timed one. A second rather than a millisecond because iCalendar's own stamps
 * have no milliseconds in them: `writeUntil` truncates, and an `UNTIL` a millisecond before an
 * occurrence rounds back to the occurrence itself and keeps it.
 */
function lastMomentBefore(at: Date, allDay: boolean): string {
    return allDay ? formatDay(addDays(at, -1)) : new Date(at.getTime() - 1000).toISOString();
}

/**
 * A stamp as a number, for ordering. A bare `YYYY-MM-DD` is local midnight, which is where the rest
 * of this plugin puts a day (`startsAt`), and anything unreadable sorts last so that a stamp nobody
 * can parse is never silently treated as ancient history.
 */
function momentOf(stamp: string): number {
    const at = isDateOnly(stamp) ? localMidnightOf(stamp) : new Date(stamp);
    return Number.isNaN(at.getTime()) ? Number.POSITIVE_INFINITY : at.getTime();
}

/**
 * When this occurrence *used* to be, if it has actually moved — formatted for a reader — and nothing
 * when it still sits where the rule put it.
 *
 * The comparison is on the minute, like every other stamp comparison here: an exception minted from
 * its own occurrence carries a `start` and a `recurrenceId` that are the same moment written by two
 * different code paths, and a banner announcing that it was moved from where it is would be worse
 * than no banner.
 */
export function movedFrom(fields: EventFields, locale: string): string {
    if (!fields.recurrenceId) {
        return "";
    }
    const from = fields.allDay || isDateOnly(fields.recurrenceId) ? fields.recurrenceId.slice(0, 10) : fields.recurrenceId;
    if (occurrenceKey(from, fields.allDay) === occurrenceKey(fields.start, fields.allDay)) {
        return "";
    }
    return formatWhen({ ...fields, start: from, end: from }, locale);
}

/**
 * The same person, with everything that records a **message** to them cleared.
 *
 * Written as a copy of the fields that stay rather than as a destructuring of the ones that go: the
 * three being dropped are optional, and a rest-spread leaves three names nothing reads, which is what
 * the linter is right about. What survives is who they are and what they have said; what goes is when
 * we wrote to them, which message it was, and whether it failed.
 */
function unsent(invitee: Invitee): Invitee {
    return {
        channel: invitee.channel,
        address: invitee.address,
        name: invitee.name,
        providerId: invitee.providerId,
        ...(invitee.containerId ? { containerId: invitee.containerId } : {}),
        ...(invitee.via ? { via: invitee.via } : {}),
        ...(invitee.partstat ? { partstat: invitee.partstat } : {}),
        ...(invitee.answeredAt ? { answeredAt: invitee.answeredAt } : {})
    };
}

/**
 * How long an occurrence lasts, in milliseconds — the span `occurrenceOf` carries across.
 *
 * Here rather than written out at the call sites because it has to be *exactly* what `occurrencesIn`
 * computes, or an override is minted a day or an hour off the occurrence it replaces. `endsAt` is
 * what makes it right for an all-day event, whose stored `end` is the last day and inclusive.
 */
export function spanOf(fields: EventFields): number {
    const from = startsAt(fields).getTime();
    const to = endsAt(fields).getTime();
    return Number.isFinite(from) && Number.isFinite(to) ? Math.max(to - from, 0) : 0;
}
