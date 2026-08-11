import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";

/**
 * Sibling order is a fractional index: a string compared lexicographically, chosen so that inserting
 * between two neighbours never renumbers anything else. That matters because reordering is a
 * concurrent operation — two people dropping items into the same list must not fight over integer
 * positions, and a move must be one row update, not a rewrite of the whole list.
 *
 * The algorithm is subtle in exactly the places it looks trivial (repeated insertion at the very
 * front, the trailing-zero invariant that keeps "insert before" always possible), so this wraps the
 * `fractional-indexing` implementation rather than reproducing it. What lives here is only the naming
 * and the null-vs-undefined convention the rest of the codebase uses.
 */

/**
 * A key strictly between `before` and `after`. Pass null for either end: `between(null, x)` sorts
 * before everything, `between(x, null)` after everything, `between()` is the first key in a list.
 */
export function between(before: string | null = null, after: string | null = null): string {
    return generateKeyBetween(before, after);
}

/** `count` keys in order, all strictly between the bounds. Used when seeding or bulk-inserting. */
export function betweenMany(before: string | null, after: string | null, count: number): string[] {
    return generateNKeysBetween(before, after, count);
}

/** Appends after the last key of a list, or produces the first key when the list is empty. */
export function appendAfter(last: string | null | undefined): string {
    return generateKeyBetween(last ?? null, null);
}
