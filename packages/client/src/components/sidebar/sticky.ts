/**
 * **The open levels a reader is inside, pinned at the top of the sidebar** — VS Code's sticky scroll,
 * which its explorer tree has as well as its editor.
 *
 * A level with a thousand things in it is a level whose own row is a thousand rows away by the time
 * anybody is reading the middle of it, and the row is the only place it can be closed from. Scrolling
 * back up to it is not a gesture anyone will make twice. So while an open row's children are on screen
 * and the row itself has scrolled off the top, the row is held at the top of the scroll box: the
 * same row, the same chevron, the same click and menu, with the levels around it stacked outermost
 * first.
 *
 * Everything here is arithmetic over the flat list, and that is what keeps it cheap enough to run on
 * every scroll event. The list is virtualised at a fixed stride (`flatten.ts`), so where a row is drawn
 * is `index × stride` and nothing has to be measured: {@link stickyShape} is one pass when the rows
 * change, and {@link pinnedRows} is a handful of steps up the parent pointers per scroll — no layout,
 * no element lookup, no observer per row.
 *
 * The algorithm is VS Code's (`StickyScrollController.findStickyState` in `abstractTree.ts`), on
 * indices instead of tree nodes:
 *
 * 1. Look at the row under the bottom edge of what is pinned so far — the first row a reader can
 *    actually see.
 * 2. Walk up from it to the row that sits directly inside the last pinned one. That is the next level
 *    the reader is inside; pin it.
 * 3. Unless it *is* the row being looked at and that row starts exactly at the edge: it is already
 *    standing where it would be held, so there is nothing to pin.
 * 4. Repeat with the edge one row lower, until there is nothing more to pin or the stack is full.
 *
 * A pinned row is never drawn lower than its own last descendant. When the level ends and the next
 * sibling arrives at the bottom of the stack, the pinned row is pushed up by it instead of being
 * covered or vanishing, so the handover is continuous in both directions.
 */

/** How many rows the stack may hold at most — VS Code's is seven, which in a sidebar is a page. */
export const MAX_PINNED = 5;
/** And how much of the scroll box, so a short box keeps most of its height for the rows. VS Code's 40%. */
export const MAX_PINNED_SHARE = 0.4;

/**
 * The tree's shape, read off the flat list once per change of the rows.
 *
 * Depth is all the flat list says about nesting, and it says enough: a row's parent is the nearest row
 * above it that is shallower, and its subtree runs until the next row that is not deeper. Kept as typed
 * arrays because the scroll handler only ever indexes them.
 */
export interface StickyShape {
    /** The row each row sits directly inside, or `-1` at the top. */
    readonly parent: Int32Array;
    /** Each row's last descendant: the row itself when nothing is open under it. */
    readonly last: Int32Array;
}

/**
 * Where a row of the stack is drawn. `top` is measured from the top of the scroll box's visible area,
 * so it is the slot the row holds — `slot × stride` — or less while the next sibling is pushing it out.
 */
export interface PinnedRow {
    index: number;
    top: number;
}

/** Derives each row's parent and last descendant from the flat list's depths in one pass. See {@link StickyShape}. */
export function stickyShape(rows: readonly { depth: number }[]): StickyShape {
    const count = rows.length;
    const parent = new Int32Array(count).fill(-1);
    const last = new Int32Array(count);
    /** The rows whose subtree is still running, outermost first. */
    const open: number[] = [];
    for (let index = 0; index < count; index += 1) {
        const depth = rows[index]!.depth;
        while (open.length > 0 && rows[open[open.length - 1]!]!.depth >= depth) {
            last[open.pop()!] = index - 1;
        }
        parent[index] = open.length > 0 ? open[open.length - 1]! : -1;
        open.push(index);
    }
    for (const index of open) {
        last[index] = count - 1;
    }
    return { parent, last };
}

/**
 * How many rows the stack may hold in a scroll box this tall.
 *
 * Zero for a box too short to give any of it away — a stack that covers most of what can be seen is
 * worse than scrolling.
 */
export function stickyCap(viewportHeight: number, stride: number): number {
    if (viewportHeight <= 0 || stride <= 0) {
        return 0;
    }
    return Math.min(MAX_PINNED, Math.floor((viewportHeight * MAX_PINNED_SHARE) / stride));
}

/**
 * The rows to pin when the list is scrolled `offset` pixels past its first row, outermost first.
 *
 * **A full stack keeps its outermost rows and drops the innermost**, as VS Code does. The other way
 * round was considered — the innermost level is the one a reader is most likely to want to close — and
 * rejected on two grounds that are properties of the stack rather than of taste:
 *
 * - **It stays a path.** Every pinned row is the parent of the one below it, starting from the top
 *   level, so the stack reads as a breadcrumb with no gap in it. Dropping the outer rows leaves a stack
 *   that starts four levels down, looks like the top of the tree, and needs an ellipsis to be honest.
 * - **It stays continuous.** Each row is found by looking just below the stack drawn so far; with the
 *   outer rows dropped the inner ones would be found by looking below a stack that is *not* drawn,
 *   one or more rows further down — so a row could show both in the stack and in its own place, and
 *   the whole stack would jump a row each time a level opened or ended under it.
 *
 * Nothing becomes unreachable either way: the deepest pinned row closes everything inside it and lands
 * the reader on it, and the keyboard's Left climbs one level at a time from any row.
 */
export function pinnedRows(shape: StickyShape, offset: number, stride: number, cap: number): PinnedRow[] {
    const pinned: PinnedRow[] = [];
    if (offset <= 0 || stride <= 0 || cap <= 0) {
        return pinned;
    }
    const count = shape.parent.length;
    let previous = -1;
    while (pinned.length < cap) {
        const edge = offset + pinned.length * stride;
        const at = Math.floor(edge / stride);
        if (at >= count) {
            break;
        }
        // Up from the row at the edge to the one directly inside the last pinned row. Every row passed
        // on the way is an ancestor of a visible row, so it is open by construction; only the row at
        // the edge itself may turn out to have nothing under it.
        let candidate = at;
        let walker = shape.parent[at]!;
        while (walker !== -1 && walker !== previous) {
            candidate = walker;
            walker = shape.parent[walker]!;
        }
        // Walked off the top without meeting the last pinned row: the row at the edge is already past
        // that level, which has ended — it is being pushed out, and nothing deeper belongs under it.
        if (walker !== previous) {
            break;
        }
        if (candidate === at && (shape.last[at]! === at || at * stride === edge)) {
            break;
        }
        const slot = pinned.length * stride;
        pinned.push({ index: candidate, top: Math.min(slot, shape.last[candidate]! * stride - offset) });
        previous = candidate;
    }
    return pinned;
}

/** How far down the stack reaches at `offset`: the first line of the scroll box a real row is seen on. */
export function stackBottom(pinned: readonly PinnedRow[], stride: number): number {
    let bottom = 0;
    for (const row of pinned) {
        bottom = Math.max(bottom, row.top + stride);
    }
    return bottom;
}

/**
 * The offset at which row `index` — with `margin` pixels to spare above it — is no longer under the
 * stack, starting from `offset`. Returns `offset` unchanged when it already is.
 *
 * The keyboard is what needs this. Arrow keys walk the tree upwards by scrolling it, and a row brought
 * in at the top edge lands behind the very ancestors that pin themselves there — the focus is then on a
 * row nobody can see. The stack at the new position depends on the position, so this settles in a
 * couple of steps rather than in one: scrolling up shortens the stack as often as not.
 */
export function offsetToClear(
    shape: StickyShape,
    index: number,
    offset: number,
    stride: number,
    cap: number,
    margin = 0
): number {
    let target = offset;
    for (let attempt = 0; attempt < 4; attempt += 1) {
        const covered = stackBottom(pinnedRows(shape, target, stride, cap), stride);
        const top = index * stride - target;
        if (top >= covered + margin) {
            break;
        }
        target = index * stride - covered - margin;
    }
    return Math.max(0, target);
}
