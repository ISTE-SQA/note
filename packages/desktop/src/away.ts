/**
 * What the socket does while the Android app is off the screen (ADR 0211), as one rule.
 *
 * Pure, because it is the one piece of `core.ts`'s away handling with a decision in it: the socket is
 * kept while the app is in front, or while a background pass (a WorkManager job, the one time Android
 * lets a cached app use the network) needs it, and never on a metered connection the person has not
 * allowed.
 */
export interface AwayState {
    /** Nobody has the app on the screen. */
    away: boolean;
    /** The connection's cost allows background work (`networkAllowed` in `core.ts`). */
    allowed: boolean;
    /** A background pass is running. */
    passing: boolean;
}

/**
 * Whether the sync socket is held down. It carries pushed rows, which a window on the screen or a
 * pass wants and nothing else does.
 */
export function socketHeld(state: AwayState): boolean {
    return !state.allowed || (state.away && !state.passing);
}
