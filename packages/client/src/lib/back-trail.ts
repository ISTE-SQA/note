/**
 * **Where the reader was**, for a phone's back gesture (ADR 0214).
 *
 * Every move from one tab to another — opening a new one, switching to one that was already open,
 * another workspace, a view replaced in its tab — is one {@link Move}, and back undoes the newest.
 * Pure: the shell owns the list (`state/back.ts`) and applies what this decides.
 */

/** What the reader is looking at: the front tab of the active workspace. */
export interface Place {
    groupId: string | undefined;
    tabId: string | undefined;
    containerId: string | undefined;
    /** Every tab of that workspace, which is how a new tab is told from one that was already there. */
    tabIds: readonly string[];
}

/**
 * - `opened`: the tab did not exist before. Back closes it.
 * - `replaced`: the same tab now shows something else. Back puts the old container back in it.
 * - `switched`: another tab, or another workspace, that was already open. Back returns to the old one.
 */
export type MoveKind = "opened" | "replaced" | "switched";

export interface Move {
    kind: MoveKind;
    from: Place;
    to: Place;
}

/** How far back a phone remembers. */
export const trailLimit = 50;

/**
 * The move from `before` to `now`, or `undefined` when there was none worth going back over:
 * nothing changed, the shell was still loading, or the tab in front was **closed**. Closing is not
 * somewhere the reader went, and back reopening what they just closed would be the opposite of undo.
 */
export function moveBetween(before: Place | undefined, now: Place): Move | undefined {
    if (!before?.groupId || !now.groupId) {
        return undefined;
    }
    const sameGroup = before.groupId === now.groupId;
    if (sameGroup && before.tabId === now.tabId) {
        if (before.containerId === now.containerId || !before.containerId || !now.tabId) {
            return undefined;
        }
        return { kind: "replaced", from: before, to: now };
    }
    if (sameGroup && before.tabId !== undefined && !now.tabIds.includes(before.tabId)) {
        return undefined;
    }
    const opened = sameGroup && now.tabId !== undefined && !before.tabIds.includes(now.tabId);
    return { kind: opened ? "opened" : "switched", from: before, to: now };
}

/** Appends a move, keeping only the newest {@link trailLimit}. */
export function extend(trail: readonly Move[], move: Move): Move[] {
    const next = [...trail, move];
    return next.length > trailLimit ? next.slice(next.length - trailLimit) : next;
}
