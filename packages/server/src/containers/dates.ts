/**
 * Which of a container's four dates a person is shown, in one place (ADR 0184).
 *
 * `@note/protocol` states the same rule over the wire shape, for the shell and for the desktop copy;
 * this is it over a database row, whose dates are `Date`s and whose source pair may be null. Two
 * expressions of one rule rather than one, because a row is not a DTO and converting one into the
 * other to ask what date it has would be a conversion per row of every listing in the instance.
 *
 * Keep them in step. A filter that resolves a date differently from the column beside it is a search
 * that disagrees with its own results, and neither half looks wrong on its own.
 */

/** When it was made, as a person means it: the source's date where there is one, ours otherwise. */
export function shownCreatedAt(row: { createdAt: Date; sourceCreatedAt: Date | null }): Date {
    return row.sourceCreatedAt ?? row.createdAt;
}

/**
 * When it last changed, as a person means it.
 *
 * The middle fallback is the one that matters: a mail has a sent date and no edit date, so its last
 * change is the day it was sent — not the afternoon a mirror wrote it here, which is the same
 * afternoon for every message of a nine-year import and orders nothing.
 */
export function shownUpdatedAt(row: {
    updatedAt: Date;
    sourceCreatedAt: Date | null;
    sourceUpdatedAt: Date | null;
}): Date {
    return row.sourceUpdatedAt ?? row.sourceCreatedAt ?? row.updatedAt;
}
