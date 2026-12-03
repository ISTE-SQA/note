/**
 * Where the reader is in the transcript, kept while everything around them moves: the pin to the
 * newest message, the row they are reading (the anchor), and whether a scroll was theirs or the
 * layout's.
 *
 * A module of its own because it is the transcript's one piece of scroll machinery, and it knows
 * nothing about what is in the rows — only their boxes, and the reader's input.
 */
import { nextTick, onBeforeUnmount, onMounted, ref, type ComputedRef, type Ref } from "vue";

/**
 * **The row the reader is looking at**, and where in the pane it is.
 *
 * The first shown row whose bottom is below the top of the pane: the one at the top of what is being
 * read. Hidden rows are passed over, because they are the ones still changing size. Kept on every
 * scroll and re-applied whenever the transcript changes height underneath a reader who is not pinned
 * to the end — a page arriving above, rows dropped below, an embed above the view finishing — so
 * nothing but the reader moves what the reader sees.
 */
export interface Anchor {
    id: string;
    offset: number;
    /** Where the row was on the screen, and how wide the pane was, for {@link unmovedOnScreen}. */
    screen: number;
    width: number;
}

/**
 * Keeping the newest message in sight.
 *
 * Only when the reader is already at the bottom: a conversation that yanks itself downwards while
 * somebody is reading yesterday's messages is the single most irritating thing a chat client does.
 */
const STICK_WITHIN = 120;

const READER_WINDOW = 600;

const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

/** The transcript's scroll state, as {@link useReaderScroll} hands it to the view. */
export interface ReaderScroll {
    /** The transcript's scrolling box (`log` in the view). */
    log: ComputedRef<HTMLElement | undefined>;
    /** Whether the window reaches the room's newest message. */
    atNewest: Ref<boolean>;
    /**
     * **Whether the end is where we mean to be**, which is not the same question as whether we are there.
     *
     * Scrolling to the bottom once, on the tick after the messages render, is not enough and was what this
     * did. A message is not finished when it is in the DOM: an attachment loads, a picture decodes, and an
     * embedded container is mounted through the platform — a whole plugin instance in a shadow root, two
     * async hops away — and every one of those arrives *after* the scroll and adds its height below the
     * reader. Measured on opening a DM with eleven embeds in it: the transcript settled 1283px short, a
     * page and a half above the newest message, and stayed there. It reads as a chat client that opens in
     * the middle of last week.
     *
     * So the intent is kept rather than the position, and the observer below re-applies it every time the
     * transcript changes height. It is dropped the moment the reader scrolls away from the end, which is
     * the rule this had already: `onScroll` is what clears it, and coming back within `STICK_WITHIN`
     * restores it.
     */
    pinned: Ref<boolean>;
    /**
     * **When the reader last touched the transcript**, which is the only thing allowed to give up the pin.
     *
     * This used to be inferred from the scroll event itself — `scrollTop` went up and the content did not
     * shrink, so it must have been the reader — and every version of that inference had a case where
     * layout alone satisfied it. A scroller clamps its own `scrollTop` when content above shrinks; the
     * browser's scroll anchoring nudges it when an embed above the view changes size; and when one embed
     * shrinks while another grows in the same frame, the total height has not shrunk and `scrollTop` has
     * gone up, which is exactly what a reader looks like. That dropped the pin with nobody touching
     * anything, and every embed that finished afterwards pushed the newest message further off the
     * screen: "sometimes, when opening it, it does not scroll to the most recent message after all the
     * embeds loaded" (2026-09-13, a room ending in six messages with files).
     *
     * So the question is asked of the input instead of the position. A wheel, a touch, a scroll key or a
     * press on the scrollbar marks the reader as present; a scroll that arrives within {@link READER_WINDOW}
     * of one, and leaves the end, is theirs. Nothing the layout does can produce any of those events.
     */
    readerAt: number;
    /** A press on the scrollbar lasts as long as the button is held, however long the drag takes. */
    readerHolding: boolean;
    /** The row the reader's place is held by ({@link Anchor}). */
    anchor: Anchor | undefined;
    noteReader(event: Event): void;
    readerIsScrolling(): boolean;
    atBottom(): boolean;
    toBottom(): void;
    stickToBottom(force?: boolean): Promise<void>;
    captureAnchor(): Anchor | undefined;
    holdAnchor(): void;
    /** A room being opened: pinned to its newest message, with no reader and no anchor. */
    resetReader(): void;
}

/**
 * The scroll state of the transcript scrolled by `log`, whose content is wrapped by `reel`. Call during
 * setup: the two size observers are started once the view is mounted.
 */
export function useReaderScroll(
    log: ComputedRef<HTMLElement | undefined>,
    reel: Readonly<Ref<HTMLElement | null>>,
    atNewest: Ref<boolean>
): ReaderScroll {
    const scroll: ReaderScroll = {
        log,
        atNewest,
        pinned: ref(true),
        readerAt: 0,
        readerHolding: false,
        anchor: undefined,
        noteReader: (event) => noteReader(scroll, event),
        readerIsScrolling: () => readerIsScrolling(scroll),
        atBottom: () => atBottom(scroll),
        toBottom: () => toBottom(scroll),
        stickToBottom: (force) => stickToBottom(scroll, force),
        captureAnchor: () => captureAnchor(scroll),
        holdAnchor: () => holdAnchor(scroll),
        resetReader: () => {
            scroll.pinned.value = true;
            scroll.readerAt = 0;
            scroll.anchor = undefined;
        }
    };
    onMounted(() => observeReel(scroll, reel));
    onMounted(() => observeLog(scroll));
    return scroll;
}

/** The row for a message in the transcript scrolled by `log` — never one in the thread panel. */
export function messageRow(log: HTMLElement | undefined, containerId: string): HTMLElement | undefined {
    return (
        log?.querySelector<HTMLElement>(`[data-slot=chat-message][data-container-id="${CSS.escape(containerId)}"]`) ??
        undefined
    );
}

function atBottom(scroll: ReaderScroll): boolean {
    const element = scroll.log.value;
    return !element || element.scrollHeight - element.scrollTop - element.clientHeight < STICK_WITHIN;
}

function noteReader(scroll: ReaderScroll, event: Event): void {
    if (event instanceof KeyboardEvent && !SCROLL_KEYS.has(event.key)) {
        return;
    }
    scroll.readerAt = performance.now();
    if (event.type === "pointerdown") {
        scroll.readerHolding = true;
        // A finger that starts a pan never sends `pointerup`: the browser takes the gesture over and
        // ends the pointer with `pointercancel`. Waiting for `pointerup` alone left every swipe on a
        // phone holding the transcript "touched" until the next tap.
        const release = (): void => {
            scroll.readerHolding = false;
            scroll.readerAt = performance.now();
            window.removeEventListener("pointerup", release);
            window.removeEventListener("pointercancel", release);
        };
        window.addEventListener("pointerup", release);
        window.addEventListener("pointercancel", release);
    }
}

function readerIsScrolling(scroll: ReaderScroll): boolean {
    return scroll.readerHolding || performance.now() - scroll.readerAt < READER_WINDOW;
}

function toBottom(scroll: ReaderScroll): void {
    const element = scroll.log.value;
    if (!element) {
        return;
    }
    element.scrollTop = element.scrollHeight;
}

/**
 * **This may raise the pin and must never lower it.** Only the reader gives it up, by scrolling away
 * from the end, and `onScroll` is the one place that decides that.
 *
 * It used to be `pinned.value = force || atBottom()`, and the difference is the whole bug the
 * reporter kept seeing. One of the callers is a **picture finishing loading** (`MessageBody` emits
 * `shown` from an image's `load`), and a picture that has just loaded is a picture that has just made
 * the transcript several hundred pixels taller — so `atBottom()` at that instant is *false*, and the
 * event whose entire purpose was to restore the end was the event that gave it up. Nothing afterwards
 * could put it back: the reel's observer only re-pins something still pinned. Measured on a room with
 * one 1400×900 screenshot in it: 733px short of the newest message, and it stayed there for as long
 * as the room was open.
 */
async function stickToBottom(scroll: ReaderScroll, force = false): Promise<void> {
    if (force || (atBottom(scroll) && scroll.atNewest.value)) {
        scroll.pinned.value = true;
    }
    await nextTick();
    if (scroll.pinned.value) {
        toBottom(scroll);
    }
}

function captureAnchor(scroll: ReaderScroll): Anchor | undefined {
    const element = scroll.log.value;
    if (!element) {
        return undefined;
    }
    const top = element.getBoundingClientRect().top;
    const rows = [...element.querySelectorAll<HTMLElement>("[data-slot=chat-message]")];
    // In document order, so a binary search finds the first row reaching below the top of the pane.
    let low = 0;
    let high = rows.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (rows[middle]!.getBoundingClientRect().bottom > top) {
            high = middle;
        } else {
            low = middle + 1;
        }
    }
    for (let index = low; index < rows.length; index += 1) {
        const row = rows[index]!;
        if (row.dataset.settling === undefined && row.dataset.containerId) {
            const screen = row.getBoundingClientRect().top;
            return { id: row.dataset.containerId, offset: screen - top, screen, width: element.clientWidth };
        }
    }
    return undefined;
}

/** Puts the anchored row back where it was in the pane. Idempotent: a second call moves nothing. */
function holdAnchor(scroll: ReaderScroll): void {
    const element = scroll.log.value;
    const held = scroll.anchor;
    if (!element || !held) {
        return;
    }
    const row = messageRow(scroll.log.value, held.id);
    if (!row) {
        return;
    }
    const drift = row.getBoundingClientRect().top - element.getBoundingClientRect().top - held.offset;
    if (Math.abs(drift) >= 1) {
        element.scrollTop += drift;
    }
}

/**
 * Whether the anchored row is still where the reader saw it **on the screen**, in a pane of the same
 * width — as opposed to {@link holdAnchor}, which keeps it where it was **in the pane**.
 *
 * The two only disagree when the pane itself moves on the screen, and on the phone that happens every
 * time the shell's bars come back or go away: the page gives up or takes the header's height at its
 * top, and the shell scrolls the view by the same amount in the same frame so the text under the
 * finger stays put (`MobilePage.vue`). Holding the anchor in the pane afterwards undid exactly that,
 * and the transcript jumped by the header's height whenever the bars reappeared (2026-10-01: "when I
 * scroll up so the top and bottom controls appear, the chat jumps a bit; documents do not").
 */
function unmovedOnScreen(scroll: ReaderScroll): boolean {
    const element = scroll.log.value;
    const held = scroll.anchor;
    if (!element || !held || element.clientWidth !== held.width) {
        return false;
    }
    const row = messageRow(scroll.log.value, held.id);
    return row !== undefined && Math.abs(row.getBoundingClientRect().top - held.screen) < 1;
}

/**
 * The transcript's height, watched.
 *
 * On the **reel** rather than on the scroller: a `ResizeObserver` reports an element's own box, and
 * the scroller's box is the pane — it does not change when a picture inside it doubles in height. The
 * reel is the one element that wraps everything in the log, so its box *is* the content's height.
 */
function observeReel(scroll: ReaderScroll, reel: Readonly<Ref<HTMLElement | null>>): void {
    const element = reel.value;
    if (!element) {
        return;
    }
    evenOut(element);
    let seen = element.getBoundingClientRect().height;
    const observer = new ResizeObserver((entries) => {
        const height = entries[0]?.contentRect.height ?? seen;
        if (height === seen) {
            return;
        }
        seen = height + evenOut(element);
        if (scroll.pinned.value) {
            toBottom(scroll);
        } else {
            holdAnchor(scroll);
        }
    });
    observer.observe(element);
    onBeforeUnmount(() => observer.disconnect());
}

/**
 * **The transcript's height, kept to a whole number of pixels** by the sliver at its top
 * (`[data-slot=chat-log-even]`), so that whatever is added above the reader moves nothing they see.
 * Answers how much taller the reel became, which is what its observer will report next.
 *
 * A message row is not a whole number of pixels tall — rem spacing, small text and the display's
 * scaling see to that (52.7px is typical) — so a page of history prepended above the reader is, say,
 * 263.5px. The scroll offset can only follow in whole pixels, 263 or 264, and whatever was on
 * screen moved by the half pixel left over, up on one page and down on the next. A room opening loads
 * pages one after another while the reader looks at its newest messages, and those messages shook a
 * pixel up and down for as long as that lasted (2026-12-03, "it sometimes feels for a few seconds that
 * some stuff wiggles a few pixels up and down"). Measured on a room of 49 messages: seven such moves
 * in the first second, each of every row on screen.
 *
 * With the whole always whole, every change to its height is too, and both the pin to the end and the
 * anchor hold can follow it exactly. The sliver is at the **top** because what the reader is looking at
 * is measured from the bottom when pinned and from a row when not, and neither has anything above it
 * but older messages.
 */
function evenOut(reel: HTMLElement): number {
    const sliver = reel.firstElementChild;
    if (!(sliver instanceof HTMLElement) || sliver.dataset.slot !== "chat-log-even") {
        return 0;
    }
    const had = sliver.getBoundingClientRect().height;
    const natural = reel.getBoundingClientRect().height - had;
    // Whole CSS pixels, not device pixels: Chromium scrolls in whole CSS pixels at any display scaling
    // (measured at 1.25, where rounding to device pixels still left a 0.8px move on some pages). The
    // 0.01 keeps a height that is whole but for layout's 1/64px units from gaining a pixel.
    const want = Math.max(0, Math.ceil(natural - 0.01) - natural);
    if (Math.abs(want - had) < 0.001) {
        return 0;
    }
    sliver.style.height = `${want}px`;
    return want - had;
}

/**
 * **The window onto the transcript changing size**, which the reel cannot see.
 *
 * A pane split, the thread panel opening beside the room, the composer growing under a long paste, a
 * tab that was hidden being shown: the content is the same height and the box looking at it is not,
 * so the reel's observer stays silent and a pinned room is left short of its end by the difference.
 */
function observeLog(scroll: ReaderScroll): void {
    const element = scroll.log.value;
    if (!element) {
        return;
    }
    const observer = new ResizeObserver(() => {
        // The pane moved around rows that stayed put on the screen: the phone's bars, with the shell
        // having already kept the reader's place (see `unmovedOnScreen`). Not pinned, there is nothing
        // left to hold. Pinned, but in the middle of the reader's own scroll, the end is no longer what
        // they are looking at — snapping to it threw the transcript against the finger by the height
        // of both bars as soon as a scroll up from the end brought them back.
        if (unmovedOnScreen(scroll) && (!scroll.pinned.value || readerIsScrolling(scroll))) {
            scroll.anchor = captureAnchor(scroll);
            return;
        }
        if (scroll.pinned.value) {
            toBottom(scroll);
        } else {
            holdAnchor(scroll);
        }
    });
    observer.observe(element);
    onBeforeUnmount(() => observer.disconnect());
}
