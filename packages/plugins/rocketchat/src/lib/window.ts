import type { Container } from "@note/protocol";
import type { MessageInfo } from "./config.js";

/**
 * The transcript's window over a room (ADR 0179).
 *
 * **A bounded run of messages, not a view onto all of them.** The rows the reader can see are the
 * rows that are mounted, and paging in one direction drops rows off the other end — so a room with
 * fifty thousand messages in it costs exactly what a room with two hundred costs, in requests, in
 * components and in memory.
 *
 * This is deliberately *not* an offset-computing virtualiser, and the reason is the rest of this
 * conversation. A message's height is not known when it is mounted: an attachment loads, a picture
 * decodes, an embedded container mounts a whole plugin in a shadow root two async hops later. A
 * virtualiser has to guess those heights to place the rows it is not drawing, and every guess it gets
 * wrong is a scroll jump — in a component whose `pinned` machinery exists precisely because heights
 * arrive late. Dropping rows instead of estimating them means nothing is ever placed by arithmetic:
 * every row on screen is a real box the browser measured.
 *
 * The trade is the scrollbar, which describes the window rather than the room. That is what every
 * chat client of this shape does, and it is the honest one: a scrollbar over a decade of history is
 * not a control anybody can aim.
 */

export interface Stored {
    container: Container;
    info: MessageInfo;
}

/** How many messages one request asks for, at either end. */
export const PAGE = 50;

/**
 * The most messages mounted at once.
 *
 * Four pages: enough that paging up twice does not immediately drop what the reader just came from,
 * and small enough that the DOM is a fixed cost. The number is a balance rather than a measurement —
 * what matters is that there *is* one.
 */
export const MOUNTED_MAX = 200;

/**
 * How many of a room's newest messages are drawn before anything else, when it opens.
 *
 * A page is fifty messages and a screen is ten to twenty, and on a phone-speed CPU drawing the other
 * thirty or so — their rows, their markdown, their layout — was most of the time a room spent behind
 * "Loading…" before anybody could read it. So a room opens on its newest messages, as many more as it
 * takes to fill the pane, and the rest are drawn above them straight afterwards (`Conversation.vue`,
 * `drawnFrom`).
 */
export const FIRST_DRAWN = 12;

/** How many more messages are drawn at a time after those, from the window already in memory. */
export const DRAWN_STEP = 5;

/**
 * The oldest message to draw once `count` more are drawn above `from` — or `undefined` when that
 * reaches the start of `rows`, meaning all of them are drawn.
 *
 * Without `from`, nothing is drawn yet and the count is taken from the newest end. A `from` that is
 * not in `rows` any more — deleted, or trimmed off the window — says nothing about what is drawn,
 * and the answer is all of it: drawing too much costs a moment, hiding a row somebody is reading
 * would be a fault.
 */
export function drawnFrom(rows: Stored[], count: number, from?: string): string | undefined {
    const at = from === undefined ? rows.length : rows.findIndex((row) => row.container.id === from);
    if (at === -1) {
        return undefined;
    }
    const start = at - count;
    return start > 0 ? rows[start]!.container.id : undefined;
}

/** Which end of the window a page was added to, and therefore which end gets trimmed. */
export type End = "older" | "newer";

export interface Windowed {
    rows: Stored[];
    /**
     * Whether the far end was cut to keep inside {@link MOUNTED_MAX}.
     *
     * The caller needs it because dropping the newest rows means the window no longer reaches the
     * present, and a transcript that is not at the present must stop following new messages and say
     * so — otherwise it silently stops being live while still looking live.
     */
    trimmed: boolean;
}

/**
 * Adds a page to one end, de-duplicated, and trims the other end to the bound.
 *
 * De-duplication is not defensive: a page boundary and a message arriving over the socket race each
 * other routinely, and the same container can reach the window twice within a frame. Keyed by
 * container id, keeping the copy that arrived last, because that is the one whose config is freshest.
 */
export function extend(current: Stored[], incoming: Stored[], end: End): Windowed {
    const merged = end === "older" ? [...incoming, ...current] : [...current, ...incoming];
    const byId = new Map<string, Stored>();
    for (const row of merged) {
        byId.set(row.container.id, row);
    }
    const rows = [...byId.values()];
    if (rows.length <= MOUNTED_MAX) {
        return { rows, trimmed: false };
    }
    // Paging up drops the newest; paging down drops the oldest. The end being read from is the end
    // being kept.
    return {
        rows: end === "older" ? rows.slice(0, MOUNTED_MAX) : rows.slice(rows.length - MOUNTED_MAX),
        trimmed: true
    };
}

/**
 * A message that has just arrived, put where it belongs.
 *
 * Appended in the ordinary case, because a message that has just been said is newer than everything
 * in the window — but not assumed to be: an edit re-announces an old message, and a mirror pass can
 * write two messages in the wrong order if somebody's clock disagrees. Sorting the tail is cheap and
 * removes the whole class.
 *
 * A message already in the window is **replaced rather than added**, which is what makes this safe to
 * call on every change event for a room: a reaction and an edit both arrive as the same event.
 */
export function absorb(current: Stored[], arrival: Stored): Stored[] {
    const at = current.findIndex((row) => row.container.id === arrival.container.id);
    if (at !== -1) {
        const rows = [...current];
        rows[at] = arrival;
        return rows;
    }
    const rows = [...current, arrival];
    rows.sort((left, right) => Date.parse(left.info.at) - Date.parse(right.info.at));
    return rows.length > MOUNTED_MAX ? rows.slice(rows.length - MOUNTED_MAX) : rows;
}

/**
 * What the transcript draws: the room's own messages, oldest first.
 *
 * Two kinds of child are filtered out, and neither is an edge case.
 *
 * **A thread reply** is drawn in the panel beside the transcript rather than in it, which is what
 * `threadId` has always meant here.
 *
 * **A message mirrored because somebody clicked a search hit** (`viaSearch`, ADR 0062) is not part of
 * the room's window at all. It was fetched out of band and written now, so it sits at the end of the
 * tree's order however old it is — and drawing it would put a message from 2023 under today's, which
 * is the same fault ADR 0069 removed from the mirror, in miniature. It is reachable the way it was
 * always meant to be reached: by its own id, in its own tab.
 */
export function transcriptRows(rows: Stored[]): Stored[] {
    return rows.filter((row) => !row.info.threadId && !row.info.viaSearch);
}
