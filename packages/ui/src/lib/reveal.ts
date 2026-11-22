/**
 * Taking somebody to a place in a scroller, and marking it when they arrive.
 *
 * Every view that answers a search has to do the same three things — find the row, put it in the
 * middle of its own viewport, light it up — and until this file existed each of them did all three
 * differently. That is not a tidiness complaint: the differences were bugs, and they were the bugs
 * people actually reported.
 *
 * **Scrolling walks too far.** `element.scrollIntoView()` scrolls *every* scroller between the element
 * and the document, through shadow roots and out into the shell's own panes — so bringing a chat
 * message into view slid the whole page under the tab strip. Mail worked this out first and did the
 * arithmetic by hand against the one viewport it owns; {@link centreIn} is that arithmetic, moved
 * somewhere the other four views can reach it.
 *
 * **Arriving is not one moment.** A transcript draws forty rows, then their pictures load, then their
 * embedded containers mount and each one grows from nothing to its real height. Every one of those
 * pushes the target further down *after* the scroll has already happened, and the reader is left
 * looking at whatever slid into the middle instead. {@link revealIn} keeps correcting until the thing
 * it is pointing at stops moving, which is the only definition of "loaded" that does not require
 * every view to enumerate what it is waiting for.
 *
 * **A mark that will not re-light.** A CSS animation runs when the attribute driving it appears. Click
 * the same result a second time and the attribute is already there, so nothing happens and the app
 * looks like it ignored the click. {@link restartAnimations} rewinds instead, so the mark can be
 * spammed as hard as anybody wants to spam it.
 */

/** How the target should sit once it is in view. */
export type RevealAlign = "center" | "nearest";

export interface RevealOptions {
    /**
     * `center` for arriving somewhere — a search hit at the very bottom edge has nothing above it and
     * reads as the end of the list rather than as an answer. `nearest` for keeping a cursor visible,
     * where moving the page under a reader who can already see the row is the rude answer.
     */
    align?: RevealAlign;
    /**
     * The **hard cap** on how long to keep correcting, in milliseconds. Not a target.
     *
     * The loop stops as soon as the target holds still (see {@link RevealOptions.quiet}), so a
     * document with nothing to load pays about a frame and this number never comes up. What it bounds
     * is the pathological end — an embed that never resolves, a picture from a server that is down —
     * where the alternative is a view quietly fighting the reader's own scrolling forever.
     *
     * It is generous on purpose. Set to 2.5s it was measured giving up **mid-load**: a document of
     * sixteen embedded drawings on a throttled link landed centred, ran out of patience, and then
     * drifted 355px as the rest of them mounted — which is the whole complaint, arrived at by way of
     * a timeout rather than by not trying. Waiting costs nothing while nothing is moving, and the
     * reader's first gesture ends it regardless.
     */
    within?: number;
    /**
     * How long the target has to hold still before this is called an arrival, in milliseconds.
     *
     * Long enough to cover the gap between one embed mounting and the next starting to, short enough
     * that a still page is released almost at once.
     */
    quiet?: number;
    /**
     * The **shortest** the loop will watch for, in milliseconds, however still things look.
     *
     * Stillness cannot tell "everything has finished" from "nothing has started yet", and on a slow
     * link the second is what the first half-second looks like: the embeds' data is still in flight,
     * nothing moves, and a loop watching only for quiet concludes it has arrived. Measured on a
     * throttled link, it let go after 430ms and the page mounted 70ms later — the target ending 248px
     * off centre with nothing left watching it.
     *
     * So there is a floor. It costs a measurement per frame while nothing is happening, and it is
     * what makes "wait until the embeds are loaded" true rather than usually true.
     */
    atLeast?: number;
}

/**
 * What being taken somewhere needs of the target: where it is, in the coordinates of the page the
 * scroller is on.
 *
 * An element, all but always. A mail's original is drawn in a frame of its own (`MailHtmlView.vue`),
 * and a node in there reports a box relative to *that* document — so what mail hands over is a box
 * rather than an element (ADR 0059), which is the whole of what this ever asked for.
 */
export interface RevealBox {
    getBoundingClientRect(): DOMRect;
}

/**
 * `element`'s box in the page the reader is scrolling, however many frames down it is.
 *
 * A same-origin frame's document has an origin of its own, sitting at the frame's own box, so a rect
 * measured inside one is short by exactly that — which is a mail's original hit landing near the top
 * of the pane whatever it says.
 */
export function boxOnScreen(element: Element): RevealBox {
    return {
        getBoundingClientRect(): DOMRect {
            let rect = element.getBoundingClientRect();
            let frame = element.ownerDocument?.defaultView?.frameElement;
            while (frame) {
                const outer = frame.getBoundingClientRect();
                rect = new DOMRect(rect.x + outer.x, rect.y + outer.y, rect.width, rect.height);
                // Nested frames are not a thing a mail does, but the arithmetic is the same one twice
                // and stopping after one would be a guess rather than a rule.
                frame = frame.ownerDocument?.defaultView?.frameElement;
            }
            return rect;
        }
    };
}

/**
 * Puts `element` where {@link RevealAlign} says, moving **only** `viewport`.
 *
 * Returns whether it had to move anything, which is what the settling loop watches: a correction that
 * changes nothing is the signal that the layout above the target has stopped growing.
 */
export function centreIn(viewport: HTMLElement, element: RevealBox, align: RevealAlign = "center"): boolean {
    const target = element.getBoundingClientRect();
    const frame = viewport.getBoundingClientRect();

    let delta: number;
    if (align === "center") {
        // `max` rather than the raw offset: a row taller than the pane is read from its top, and
        // centring one would open it halfway down its own first paragraph.
        delta = target.top - frame.top - Math.max(0, (frame.height - target.height) / 2);
    } else if (target.top < frame.top) {
        delta = target.top - frame.top;
    } else if (target.bottom > frame.bottom) {
        delta = target.bottom - frame.bottom;
    } else {
        return false;
    }

    // Sub-pixel deltas are the browser's rounding, not the layout moving. Correcting them is a loop
    // that never goes quiet.
    if (Math.abs(delta) < 1) {
        return false;
    }
    const before = viewport.scrollTop;
    viewport.scrollTop = before + delta;
    // What the scroller *accepted*, not what it was asked for. At the very bottom of a transcript the
    // clamp means a centred row cannot be centred, and reporting that as movement is another loop
    // that never goes quiet.
    return Math.abs(viewport.scrollTop - before) >= 1;
}

/**
 * The settling loop currently running in a scroller, if any.
 *
 * One per viewport, because two are always a fight: a loop still holding the previous target centred
 * and a new one pulling towards the next hit will each undo the other every frame, and the reader
 * watches the pane shake. Clicking the second result means the first is no longer where they want to
 * be, so the newer loop simply wins — which is what makes a result list clickable as fast as anybody
 * can click it.
 */
const settling = new WeakMap<HTMLElement, { retired: boolean }>();

/**
 * `requestAnimationFrame`, or a timer where there is no frame loop — a test environment, mostly.
 *
 * Both are armed when there is a frame loop to ask, because *having* `requestAnimationFrame` and
 * *being given a frame* are different things: a hidden, minimised, occluded or headless window runs
 * no frame loop, and the callback is then never called rather than called late. Every await of a bare
 * frame in that window is a wait that never ends — a reveal that never arrives, and a caller that
 * never learns why.
 */
function nextFrame(): Promise<void> {
    return new Promise((resolve) => {
        if (typeof requestAnimationFrame === "function") {
            requestAnimationFrame(() => resolve());
            setTimeout(resolve, FRAME_WAIT);
        } else {
            setTimeout(resolve, 16);
        }
    });
}

/** How long a frame is waited for before a loop carries on without one. */
const FRAME_WAIT = 100;

/**
 * Takes `viewport` over for a new settling loop, retiring whichever loop held it before.
 *
 * The returned token is the loop's own: it reads `retired` once a newer call has claimed the scroller.
 */
function claimScroller(viewport: HTMLElement): { retired: boolean } {
    // Whoever was holding this scroller is done; this call is the reader's newer instruction.
    const previous = settling.get(viewport);
    if (previous) {
        previous.retired = true;
    }
    const mine = { retired: false };
    settling.set(viewport, mine);
    return mine;
}

/** The gestures that mean the reader has taken a scroller over. */
const gestures = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/**
 * Listens on a scroller, and on the same-origin frames inside it, for the reader having an opinion.
 *
 * `takenOver` turns true at the first gesture heard; `stop` removes every listener it added.
 */
class GestureWatch {
    takenOver = false;
    private readonly listening: EventTarget[] = [];
    private readonly heard = new WeakSet<Document>();
    private readonly surrender = (): void => {
        this.takenOver = true;
    };
    private readonly viewport: HTMLElement;

    constructor(viewport: HTMLElement) {
        this.viewport = viewport;
        // `passive`, because none of these is being prevented — this only listens for the reader having
        // an opinion. On the viewport rather than the window: a scroll somewhere else in the shell is not
        // this reader disagreeing with this scroller.
        //
        // The scroll area's root rather than the bare viewport where there is one, because its scrollbar
        // is the viewport's *sibling*: a drag on the thumb never reached a listener on the viewport.
        this.listen(viewport.closest("[data-slot=scroll-area]") ?? viewport);
    }

    private listen(target: EventTarget): void {
        for (const gesture of gestures) {
            target.addEventListener(gesture, this.surrender, { passive: true });
        }
        this.listening.push(target);
    }

    /**
     * **A frame in the scroller swallows the gesture.** A mail's original is drawn in a frame of its
     * own (`MailHtmlView.vue`), sized to its content so it never scrolls — a wheel over it chains out
     * and scrolls this viewport, but the `wheel` and `touchstart` were dispatched in the *frame's*
     * document and never reached the listeners above. The loop took the reader's scroll for the layout
     * moving and put the target back, every frame, for as long as it kept watching: "for a few seconds
     * after opening a thread the scroll just jitters and jumps back". So every same-origin frame inside
     * is listened to as well, re-checked each pass because frames mount and replace their documents
     * while the thread draws. A cross-origin frame cannot be listened to and is simply skipped.
     */
    listenToFrames(): void {
        for (const frame of this.viewport.querySelectorAll("iframe")) {
            let inner: Document | null = null;
            try {
                inner = frame.contentDocument;
            } catch {
                inner = null;
            }
            if (inner && !this.heard.has(inner)) {
                this.heard.add(inner);
                this.listen(inner);
            }
        }
    }

    stop(): void {
        for (const target of this.listening) {
            for (const gesture of gestures) {
                target.removeEventListener(gesture, this.surrender);
            }
        }
    }
}

/** What the settling loop remembers between frames about the target and the scroller it is in. */
interface Settle {
    /** How long, in milliseconds, nothing has moved. */
    still: number;
    /** The target's top after the last correction; `NaN` before the first. */
    previous: number;
    /** The scroller's content height at the last frame; `-1` before the first. */
    content: number;
}

/**
 * Records where `element` ended up after this frame's correction and returns how long, in
 * milliseconds, it and `viewport`'s content have held still — zero when anything moved.
 */
function holdStill(settle: Settle, viewport: HTMLElement, element: RevealBox, moved: boolean): number {
    // Measured after the correction, so this is where the target has actually ended up.
    // It drifts when something above it changes height — a picture, an embed, a page of
    // history — and holding still is the only usable definition of "everything that was
    // going to load has loaded".
    const top = element.getBoundingClientRect().top;
    /**
     * The scroller's own height counts as movement, even when the target has not moved.
     *
     * Time alone is not enough to tell "arrived" from "between two embeds". On a slow
     * link they mount seconds apart, so a loop watching only the target sees a lull,
     * calls it stillness and stops — and the next one to mount then shoves the target
     * hundreds of pixels down with nothing left watching. A content box that is still
     * changing size means the page is still arriving, wherever in it that is happening.
     */
    const height = viewport.scrollHeight;
    const grew = settle.content >= 0 && height !== settle.content;
    settle.content = height;
    const top_ = top;
    const drifted = moved || grew || Number.isNaN(settle.previous) || Math.abs(top_ - settle.previous) >= 1;
    settle.previous = top_;
    settle.still = drifted ? 0 : settle.still + 16;
    return settle.still;
}

/**
 * Scrolls to whatever `find` returns, and keeps it there while the page settles around it.
 *
 * `find` is a function rather than an element because the element is not stable: widening a transcript
 * re-renders it, an embed replaces its placeholder, and a node captured before any of that is a node
 * that is no longer in the document. Re-asking each frame costs a `querySelector` and removes a whole
 * class of "it scrolled to nothing".
 *
 * It is also how *waiting* works. A row that has not been drawn yet simply is not found, so the loop
 * spends its early frames looking rather than failing — which is what lets a caller widen a window and
 * call this immediately, instead of guessing at a `nextTick` count.
 *
 * Stops early when the reader takes over. A wheel, a touch or a drag on the scrollbar means they have
 * decided where they want to be, and a view that scrolls itself back is a view fighting its own user.
 *
 * `false` when the target never appeared within {@link RevealOptions.within} — the caller's cue to
 * fall back, usually to opening the thing in a tab.
 */
export async function revealIn(
    viewport: HTMLElement,
    find: () => RevealBox | null | undefined,
    options: RevealOptions = {}
): Promise<boolean> {
    const { align = "center", within = 10_000, quiet = 400, atLeast = 1500 } = options;

    const mine = claimScroller(viewport);
    const watch = new GestureWatch(viewport);

    try {
        const started = Date.now();
        const deadline = started + within;
        let found = false;
        const settle: Settle = { still: 0, previous: Number.NaN, content: -1 };

        while (Date.now() < deadline && !watch.takenOver && !mine.retired) {
            watch.listenToFrames();
            const element = find();
            // Re-checked after `find`, not only at the top of the loop: the reader's gesture — or a
            // click on the next result — can land at any point, and one more correction after that is
            // exactly the yank this is meant to avoid.
            if (element && !watch.takenOver && !mine.retired) {
                found = true;
                const moved = centreIn(viewport, element, align);
                if (holdStill(settle, viewport, element, moved) >= quiet && Date.now() - started >= atLeast) {
                    return true;
                }
            }
            await nextFrame();
        }
        // Taken over by the reader still counts as arrival: the row was found and shown, and they
        // scrolled on from there. Only never finding it is a failure.
        return found;
    } finally {
        watch.stop();
        if (settling.get(viewport) === mine) {
            settling.delete(viewport);
        }
    }
}

/**
 * Rewinds the CSS animations on `element` and everything under it, so a mark can be re-lit.
 *
 * The problem this solves is not visible in the code that has it: a mark driven by an attribute runs
 * its animation when the attribute *appears*, and clicking the same search result twice leaves the
 * attribute exactly where it was. Nothing changes, so nothing animates, so the second click reads as
 * having been dropped.
 *
 * `cancel()` then `play()` rather than removing and re-adding the attribute: no reflow, nothing for a
 * reactive binding to fight over, and it works mid-animation — which is the case that matters, since
 * the reason to click twice is usually that the first mark has not finished fading.
 *
 * Transitions are left alone. They belong to whatever is moving at the time — a panel opening, a
 * hover — and rewinding one of those would yank something that has nothing to do with this.
 */
export function restartAnimations(element: Element): void {
    if (typeof element.getAnimations !== "function") {
        return;
    }
    for (const animation of element.getAnimations({ subtree: true })) {
        if (!("animationName" in animation)) {
            continue;
        }
        animation.cancel();
        animation.play();
    }
}

/** The pending un-marking for an element, so that re-marking it replaces its timer rather than racing it. */
const fading = new WeakMap<Element, ReturnType<typeof setTimeout>>();

export interface FlashOptions {
    /** The attribute the stylesheet keys the mark off. */
    attribute?: string;
    /** How long the mark stays before it is taken off again. Match the animation. */
    ms?: number;
}

/**
 * Marks `element` as "you were sent here", and takes the mark off again afterwards.
 *
 * For the views that light the mark **imperatively**. A view whose template already binds the
 * attribute from reactive state keeps doing that and calls {@link restartAnimations} instead — the
 * binding is the better expression of it, and two things writing one attribute is a race.
 *
 * The timer is per element and replaces itself, which is the whole reason this is not three lines at
 * the call site: marking something that is already marked used to leave the *first* click's timer
 * running, so the second mark was taken off early — the reader clicked again and got a shorter
 * answer than they got the first time.
 */
export function flash(element: Element, options: FlashOptions = {}): void {
    const { attribute = "data-found", ms = 2000 } = options;

    clearTimeout(fading.get(element));
    element.setAttribute(attribute, "");
    restartAnimations(element);

    fading.set(
        element,
        setTimeout(() => {
            element.removeAttribute(attribute);
            fading.delete(element);
        }, ms)
    );
}

/**
 * Polls `read` until it answers, for state that arrives after the call that needs it.
 *
 * **A reveal arrives with the view, not after it** (ADR 0028). Capture opens the application and
 * hands it the thing that was clicked on the moment its instance registers — which is before the
 * pane has been laid out, before the room list has loaded, and before the row the reader is being
 * sent to exists. Every value a `reveal` reads on its first line is therefore a value that may not
 * be there yet, and reading one once is how a view comes to answer "I cannot show that" about
 * something it could have shown a frame later. The shell believes that answer and opens the target
 * in a tab of its own, so the reader gets the bare message the capture rule exists to prevent.
 *
 * `undefined` means "not yet"; anything else — `false` included — is an answer, so a caller waiting
 * on a boolean must map "not yet" to `undefined` itself.
 *
 * Bounded, and the bound is what keeps it honest: a pane that never gets a width and a message the
 * mirror never fetched are both real, and the fallback tab is the right answer to them. What the
 * wait removes is the case where the answer was only late.
 */
export async function settles<T>(read: () => T | undefined, within = 6000): Promise<T | undefined> {
    const deadline = Date.now() + within;
    for (;;) {
        const value = read();
        if (value !== undefined || Date.now() > deadline) {
            return value;
        }
        await new Promise((resolve) => setTimeout(resolve, 60));
    }
}
