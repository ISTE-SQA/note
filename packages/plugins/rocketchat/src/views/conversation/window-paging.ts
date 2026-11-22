/**
 * Moving the transcript's window over a room (ADR 0179): reading a page from either end, or around
 * one message; drawing what is in memory a few rows at a time; and the reader's input at an edge,
 * which is what asks for the next page.
 *
 * A module of its own because it is the window's one sub-protocol — keyset pages over the tree's own
 * order, one end in and the other end out — and it is the same whichever part of the view asks.
 */
import { maybeContainer } from "@note/plugin-api";
import { nextTick, type ComputedRef } from "vue";
import { readMessage } from "../../lib/config";
import { DRAWN_STEP, PAGE, drawnFrom, extend, type End, type Stored } from "../../lib/window";
import type { RoomWindow } from "./model";
import type { Anchor, ReaderScroll } from "./reader-scroll";
import type { RowSettling } from "./row-settling";

/** How close to an end counts as "at" it, in pixels. A page arrives before the reader lands. */
const NEAR_TOP = 240;

const KEYS_UP = new Set(["ArrowUp", "PageUp", "Home"]);
const KEYS_DOWN = new Set(["ArrowDown", "PageDown", "End", " "]);

/** What paging works with: the window, how it is drawn, and the parts of the view it waits on. */
interface PagingParts {
    win: RoomWindow;
    /** Everything in the window that belongs in the transcript (`channel` in the view). */
    channel: ComputedRef<Stored[]>;
    /** Where in {@link channel} drawing starts. */
    drawnStart: ComputedRef<number>;
    /** Whether anything above what is drawn can still be reached — in memory or by paging. */
    hasOlder: ComputedRef<boolean>;
    /** The texts of rows about to be drawn, read before they are. */
    loadBodies(rows: Stored[]): Promise<void>;
    rows: RowSettling;
    scroll: ReaderScroll;
}

/** {@link PagingParts}, and what only this module keeps between calls. */
interface PagingState extends PagingParts {
    /** Bumped by each run of {@link drawTheRest}, so an older run stops. */
    drawing: number;
    /** Where the finger was last, so a move can say which way it went. */
    touchY: number | undefined;
}

/** What {@link useWindowPaging} hands the view. */
interface WindowPaging {
    readPage(options: { before?: string; after?: string }): Promise<{ rows: Stored[]; more: boolean }>;
    loadAround(containerId: string): Promise<Stored | undefined>;
    drawFirstScreen(rows: string[]): Promise<void>;
    drawDownTo(containerId: string): Promise<void>;
    fillTheView(): Promise<void>;
    onScroll(): void;
    onWheel(event: WheelEvent): void;
    onTouchStart(event: TouchEvent): void;
    onTouchMove(event: TouchEvent): void;
    onKeydown(event: KeyboardEvent): void;
}

/** Paging over the window `parts.win`, drawn as `parts` describes. */
export function useWindowPaging(parts: PagingParts): WindowPaging {
    const state: PagingState = { ...parts, drawing: 0, touchY: undefined };
    return {
        readPage: (options) => readPage(state, options),
        loadAround: (containerId) => loadAround(state, containerId),
        drawFirstScreen: (rows) => drawFirstScreen(state, rows),
        drawDownTo: (containerId) => drawDownTo(state, containerId),
        fillTheView: () => fillTheView(state),
        onScroll: () => onScroll(state),
        onWheel: (event) => onWheel(state, event),
        onTouchStart: (event) => onTouchStart(state, event),
        onTouchMove: (event) => onTouchMove(state, event),
        onKeydown: (event) => onKeydown(state, event)
    };
}

/**
 * One page of a room, from whichever end the reader is reaching for (ADR 0179).
 *
 * **Keyset paging over the tree's own order**, which since ADR 0069 *is* the order the messages were
 * said in. That is the whole reason this is three lines rather than the twelve-page sweep it replaces:
 * "the newest fifty" is a query the platform can answer, and so is "the fifty before this one" and
 * "the fifty after it", each at the same cost regardless of how far back it is.
 *
 * `desc` answers newest first, so a page taken from the older end arrives backwards and is turned
 * round here — the window is always oldest-first, because that is the order it is drawn in.
 */
async function readPage(
    state: PagingState,
    options: { before?: string; after?: string }
): Promise<{ rows: Stored[]; more: boolean }> {
    const { ctx, roomId } = state.win;
    const descending = options.after === undefined;
    const answer = await ctx.containers.children(roomId.value, {
        limit: PAGE,
        dir: descending ? "desc" : "asc",
        ...(descending ? (options.before ? { after: options.before } : {}) : { after: options.after })
    });
    const rows = answer.items
        .filter((child) => child.type === "rocketchat-message")
        .map((child) => ({ container: child, info: readMessage(child) }));
    return { rows: descending ? rows.reverse() : rows, more: answer.nextCursor !== null };
}

/**
 * The window moved to sit around one message, wherever in the room it is (ADR 0179).
 *
 * **Two requests and a lookup**, and the cost does not depend on the distance: keyset paging asks
 * "the page before this id" and "the page after this id" directly, so a message 6,000 back costs what
 * one 6 back costs. That is the whole of the fix for a search hit that used to take six seconds and
 * then give up.
 *
 * The message itself is read rather than assumed: it may not be a child of this room at all — a hit
 * on another room, a container that has since been discarded by an import — and every one of those
 * ends the same way, with `undefined` and the shell opening it in a tab.
 */
async function loadAround(state: PagingState, containerId: string): Promise<Stored | undefined> {
    const { ctx, roomId, topDrawn, messages, atOldest, atNewest } = state.win;
    const container = await maybeContainer(ctx.containers, containerId);
    if (!container || container.type !== "rocketchat-message" || container.parentId !== roomId.value) {
        return undefined;
    }
    const target: Stored = { container, info: readMessage(container) };

    const [before, after] = await Promise.all([
        readPage(state, { before: containerId }).catch(() => ({ rows: [], more: true })),
        readPage(state, { after: containerId }).catch(() => ({ rows: [], more: true }))
    ]);
    const rows = [...before.rows, target, ...after.rows];
    await state.loadBodies(rows);
    // Drawn whole: the message is in the middle of it, and the reader is taken there, not to an end.
    topDrawn.value = undefined;
    messages.value = rows;
    atOldest.value = !before.more;
    atNewest.value = !after.more;
    return target;
}

/** The oldest and newest containers in the window — the cursors every page is asked for against. */
function edges(state: PagingState): { oldest?: Stored; newest?: Stored } {
    const { messages } = state.win;
    return { oldest: messages.value[0], newest: messages.value.at(-1) };
}

/**
 * The id a page towards `end` is read from — the row at that end of the window — or `undefined` when
 * that end is already the room's own, or nothing is loaded to page from.
 */
function pageCursor(state: PagingState, end: End): string | undefined {
    const { atOldest, atNewest } = state.win;
    if (end === "older" ? atOldest.value : atNewest.value) {
        return undefined;
    }
    const { oldest, newest } = edges(state);
    return end === "older" ? oldest?.container.id : newest?.container.id;
}

/** Remembers that nothing lies past `end`, so that edge stops asking for a page. */
function markEndReached(state: PagingState, end: End): void {
    const { atOldest, atNewest } = state.win;
    if (end === "older") {
        atOldest.value = true;
    } else {
        atNewest.value = true;
    }
}

/**
 * Puts a fetched page into the window at `end`, dropping what falls off the other end, and records
 * which ends are now the room's own. Returns the row the reader's place is held by, or `undefined`
 * when the reader is pinned to the present.
 */
function takePage(state: PagingState, end: End, page: { rows: Stored[]; more: boolean }): Anchor | undefined {
    const { messages, atOldest, atNewest } = state.win;
    const { pinned, captureAnchor } = state.scroll;
    // Taken now rather than before the request: the reader may have scrolled while it was out.
    const held = pinned.value ? undefined : captureAnchor();
    const windowed = extend(messages.value, page.rows, end);
    messages.value = windowed.rows;
    if (end === "older") {
        atOldest.value = !page.more;
        // Rows came off the bottom, so the present is no longer on screen — and the reader has to
        // be able to get back to it.
        if (windowed.trimmed) {
            atNewest.value = false;
            pinned.value = false;
        }
    } else {
        atNewest.value = !page.more;
        if (windowed.trimmed) {
            atOldest.value = false;
        }
    }
    return held;
}

/**
 * Scrolling to an end: one page from it, and one page off the other end.
 *
 * **The dropping is the point.** A transcript that only ever grew was the other half of what made a
 * big room unusable — eight thousand `MessageRow`s mounted, each with its avatar, its reactions and
 * possibly an embedded container, none of them ever released. Paging up now drops what is off the
 * bottom and paging down drops what is off the top, so the DOM is a fixed cost whatever the reader
 * does (ADR 0179).
 *
 * **The reader's place is kept by a row, not by an end** (`holdAnchor`). This used to hold the
 * distance to the far end — to the bottom when paging up — which is right only while nothing comes
 * off that far end. Once the window is full every page drops as much as it adds, so the view moved
 * by the height of what was dropped: paging up put the reader straight back at the top, where
 * `scrollTop` had not changed and no scroll event fired to ask for the next page. That is "when I
 * reach the top and keep scrolling it does not realise, and scrolling back a bit fixes it".
 *
 * And the page **waits for its own rows to settle** before it lets go of `paging`, so the next page
 * is asked for against real heights — and then asks again itself if the reader is still at the edge
 * ({@link checkEdges}), because a reader pushing against the top produces no scroll events at all.
 */
async function pageTowards(state: PagingState, end: End): Promise<boolean> {
    const { roomId, topDrawn, loading, failure, paging, pagingEnd } = state.win;
    if (paging.value || loading.value) {
        return false;
    }
    if (end === "older" && topDrawn.value !== undefined) {
        // What is above is in memory and only not drawn yet ({@link drawTheRest}): drawn now, no request.
        await drawOlder(state);
        void nextTick(() => checkEdges(state));
        return true;
    }
    const cursor = pageCursor(state, end);
    if (!cursor) {
        return false;
    }

    paging.value = true;
    pagingEnd.value = end;
    const asking = roomId.value;
    let landed = false;
    try {
        const page = await readPage(state, end === "older" ? { before: cursor } : { after: cursor });
        if (roomId.value !== asking) {
            return false;
        }
        if (page.rows.length === 0) {
            // Nothing above (or below) after all. Said once and remembered, or the scroll position
            // that triggered this asks again on every frame.
            markEndReached(state, end);
            return false;
        }
        await state.loadBodies(page.rows);
        if (roomId.value !== asking) {
            return false;
        }
        const held = takePage(state, end, page);

        await nextTick();
        if (held) {
            state.scroll.anchor = held;
            state.scroll.holdAnchor();
        }
        await state.rows.whenSettled();
        landed = true;
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
        // A page that could not be fetched is not a page that will arrive if asked again immediately.
        return false;
    } finally {
        paging.value = false;
    }
    if (landed) {
        // Still at the edge — a short page, or a reader who kept pushing — asks for the next one.
        void nextTick(() => checkEdges(state));
    }
    return true;
}

/**
 * More history until there is enough of it to scroll.
 *
 * A page that does not fill the pane cannot be scrolled to the top of, so without this a short first
 * page is where the conversation stops — the reader has nothing to pull on and no button to press,
 * because this is a scroll and not a button.
 */
async function fillTheView(state: PagingState): Promise<void> {
    const { hasOlder } = state;
    const { paging } = state.win;
    // Bounded, and it stops the moment a round adds nothing.
    //
    // This used to be `showOlder()` calling `fillTheView()` calling `showOlder()`, with no floor under
    // it: a room whose history could not be fetched — an empty one, a request that failed — never
    // reached its start, never gained a message, and asked again as fast as the browser could send it.
    // Four hundred requests a second, of which the visible symptom is "chat is slow".
    for (let round = 0; round < 20; round += 1) {
        const element = state.scroll.log.value;
        if (!element || !hasOlder.value || paging.value) {
            return;
        }
        if (element.scrollHeight > element.clientHeight + NEAR_TOP) {
            return;
        }
        if (!(await pageTowards(state, "older"))) {
            return;
        }
    }
}

function onScroll(state: PagingState): void {
    const { scroll } = state;
    const element = scroll.log.value;
    if (!element) {
        return;
    }
    /*
     * Reading upwards gives up the pin, and coming back to the end takes it again. This is the only
     * place the reader decides it; everywhere else it is decided by what arrived.
     *
     * Being at the end always keeps it. Leaving the end gives it up **only while the reader is
     * scrolling** (`readerAt`): a scroll with no wheel, touch, key or scrollbar press behind it
     * is the layout moving the scroller, and the layout never decides where the reader wants to be.
     */
    // Only the end of the *room* is worth holding on to. The bottom of a window paged away from the
    // present is where the next page lands, and pinned there it scrolled the reader down onto each new
    // page as it arrived — which reached the bottom again, and asked for another.
    if (scroll.atBottom() && state.win.atNewest.value) {
        scroll.pinned.value = true;
    } else if (scroll.readerIsScrolling()) {
        scroll.pinned.value = false;
    }
    scroll.anchor = scroll.captureAnchor();
    checkEdges(state);
}

/**
 * Near an end, ask for the page beyond it.
 *
 * Reaching the bottom of a window that has been paged away from the present asks for the page below
 * it, which is the only way back down through a room a page at a time.
 *
 * Called from more than the scroll event, and that is the fix for the edges. A scroller already at
 * `scrollTop` 0 fires **no** scroll event however hard the reader pushes, so a page that was refused
 * because another was still out — or one that landed and left the reader at the edge — was never asked
 * for again until they scrolled the other way first. So the reader's own input asks too
 * ({@link pushAtEdge}), and every page that lands asks once more.
 */
function checkEdges(state: PagingState): void {
    const { loading, paging } = state.win;
    const element = state.scroll.log.value;
    if (!element || loading.value || paging.value) {
        return;
    }
    if (element.scrollTop < NEAR_TOP) {
        void pageTowards(state, "older");
    } else if (element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_TOP) {
        void pageTowards(state, "newer");
    }
}

/**
 * The reader pushing towards an end — a wheel, a swipe or a key — whether or not anything scrolled.
 *
 * Only in the direction of the push, so a wheel turned downwards at the top of a short window does not
 * fetch last year.
 */
function pushAtEdge(state: PagingState, towards: End): void {
    const { loading, paging } = state.win;
    const element = state.scroll.log.value;
    if (!element || loading.value || paging.value) {
        return;
    }
    if (
        towards === "older"
            ? element.scrollTop < NEAR_TOP
            : element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_TOP
    ) {
        void pageTowards(state, towards);
    }
}

function onWheel(state: PagingState, event: WheelEvent): void {
    state.scroll.noteReader(event);
    if (event.deltaY !== 0) {
        pushAtEdge(state, event.deltaY < 0 ? "older" : "newer");
    }
}

function onTouchStart(state: PagingState, event: TouchEvent): void {
    state.scroll.noteReader(event);
    state.touchY = event.touches[0]?.clientY;
}

function onTouchMove(state: PagingState, event: TouchEvent): void {
    state.scroll.noteReader(event);
    const y = event.touches[0]?.clientY;
    if (y === undefined || state.touchY === undefined) {
        state.touchY = y;
        return;
    }
    const moved = y - state.touchY;
    state.touchY = y;
    // A finger moving down drags the content down, which is scrolling towards the top.
    if (Math.abs(moved) >= 1) {
        pushAtEdge(state, moved > 0 ? "older" : "newer");
    }
}

function onKeydown(state: PagingState, event: KeyboardEvent): void {
    state.scroll.noteReader(event);
    if (KEYS_UP.has(event.key)) {
        pushAtEdge(state, "older");
    } else if (KEYS_DOWN.has(event.key)) {
        pushAtEdge(state, "newer");
    }
}

/**
 * A room's first screen: its newest messages and as many more as it takes to fill the pane, shown
 * together once they have settled (`opening`) — then the rest of the page, above them.
 *
 * Filled by measuring rather than by counting, because a row is anything from one line to a
 * screenshot, and a first screen that fell short would have its rows pushed down the moment the ones
 * above arrived: the transcript is laid out from the top. Measuring is safe here, as it is for
 * settling, because hidden rows still take their space. Filled means what {@link fillTheView} calls
 * enough to scroll: a reader who scrolls up reaches {@link NEAR_TOP}, and that draws the next step.
 */
async function drawFirstScreen(state: PagingState, rows: string[]): Promise<void> {
    const { channel } = state;
    const { roomId, topDrawn } = state.win;
    const room = roomId.value;
    try {
        await nextTick();
        while (topDrawn.value !== undefined && roomId.value === room && !paneFilled(state)) {
            topDrawn.value = drawnFrom(channel.value, DRAWN_STEP, topDrawn.value);
            await nextTick();
        }
    } finally {
        if (state.rows.opening === rows) {
            state.rows.opening = undefined;
        }
    }
    if (roomId.value !== room) {
        return;
    }
    if (rows.length > 0) {
        state.rows.showWhenSettled(rows);
    }
    void drawTheRest(state, room);
}

/** Whether what is drawn can be scrolled, as {@link fillTheView} means it. A pane not laid out counts as full. */
function paneFilled(state: PagingState): boolean {
    const element = state.scroll.log.value;
    return !element || element.scrollHeight > element.clientHeight + NEAR_TOP;
}

/**
 * The rest of the window, above the first screen, a few messages at a time.
 *
 * Each step waits for the one before it to settle — a frame at the least — so the reader can scroll
 * and type while this runs, and every step is placed against real heights. A reader who scrolls up
 * into what is not drawn yet does not wait for it: reaching the top draws the next step at once
 * ({@link pageTowards}).
 */
async function drawTheRest(state: PagingState, room: string): Promise<void> {
    const { roomId, topDrawn } = state.win;
    const run = ++state.drawing;
    while (topDrawn.value !== undefined) {
        await state.rows.whenSettled();
        if (state.drawing !== run || roomId.value !== room) {
            return;
        }
        await drawOlder(state);
    }
}

/** The next few messages above what is drawn, from the window in memory, the reader kept where they are. */
async function drawOlder(state: PagingState): Promise<void> {
    const { channel, scroll } = state;
    const { topDrawn } = state.win;
    if (topDrawn.value === undefined) {
        return;
    }
    const held = scroll.pinned.value ? undefined : scroll.captureAnchor();
    topDrawn.value = drawnFrom(channel.value, DRAWN_STEP, topDrawn.value);
    await nextTick();
    if (held) {
        scroll.anchor = held;
        scroll.holdAnchor();
    }
}

/**
 * A message in the window that is not drawn yet, drawn — with everything below it — so there is a
 * row to go to. A quote or a search hit can point above what the rest of the page has reached.
 */
async function drawDownTo(state: PagingState, containerId: string): Promise<void> {
    const { channel, drawnStart } = state;
    const { topDrawn } = state.win;
    const at = channel.value.findIndex((row) => row.container.id === containerId);
    if (at !== -1 && at < drawnStart.value) {
        topDrawn.value = at === 0 ? undefined : containerId;
        await nextTick();
    }
}
