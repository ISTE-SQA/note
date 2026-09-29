/**
 * **Whether a message has reached its final height**, asked of the DOM (ADR 0179).
 *
 * A message row is not finished when Vue has rendered it: its attachments are listed a request later,
 * a picture decodes, and an embedded container is mounted by the shell into a shadow root two async
 * hops away — each of which makes the row taller after it is already on screen. A transcript that
 * shows rows as soon as they exist therefore rearranges itself under the reader for a second after
 * every page. So new rows are drawn **hidden** (they still take their space, so every measurement
 * about them is real), and shown once this says they have stopped changing.
 *
 * Two kinds of evidence, because neither is enough alone:
 *
 * - **Known pending work**, which is definite: an `<img>` that has not finished (or failed), an embed
 *   whose mount has not landed (`data-note-embed-loading`, or a host with nothing in its root yet), a
 *   skeleton or a "Loading…" drawn inside one, and `data-chat-pending`, which `MessageBody` sets while
 *   it is still asking what a message carried. Walked through open shadow roots, since that is where
 *   an embed keeps everything.
 * - **Stillness**, for everything nobody marks: a plugin inside an embed fetching its own content.
 *   Stillness cannot tell "finished" from "not started yet" (`@note/ui/lib/reveal`), which is why it
 *   only counts once nothing is known to be pending, and only for rows holding an embed. A row whose
 *   growth is all marked — pictures, a file listing — needs its height to hold for one look.
 *
 * And a **cap**, so a picture whose bytes never come cannot hide a message for ever.
 */

export interface SettleOptions {
    /** How long a growable row must hold its height, with nothing pending, to count as settled. */
    quiet?: number;
    /** The longest anything is kept hidden, whatever is still pending. */
    cap?: number;
    /** How often to look. */
    interval?: number;
    /** Stop early — the rows were replaced, the room was left. */
    cancelled?: () => boolean;
}

export const SETTLE_QUIET = 200;
export const SETTLE_CAP = 2500;
/** The longest the first frame is waited for before carrying on without one. */
export const FRAME_WAIT = 100;

/** Something inside `root` (or inside a shadow root under it) is known to be still loading. */
export function pendingIn(root: Element | ShadowRoot): boolean {
    for (const element of root.querySelectorAll<HTMLElement>("*")) {
        if (element.hasAttribute("data-chat-pending") || element.hasAttribute("data-note-embed-loading")) {
            return true;
        }
        if (element.getAttribute("data-slot") === "skeleton") {
            return true;
        }
        if (element instanceof HTMLImageElement && !element.complete && element.loading !== "lazy") {
            return true;
        }
        // The shell's embed placeholder while the container is being looked up (`EmbeddedContainer`).
        if (element.classList.contains("note-embedded-message") && element.classList.contains("select-none")) {
            return true;
        }
        // An embed host the renderer has not mounted into yet: no root, or a root with nothing in it.
        if (element.classList.contains("note-embed-host") && !element.shadowRoot?.childElementCount) {
            return true;
        }
        if (element.shadowRoot && pendingIn(element.shadowRoot)) {
            return true;
        }
    }
    return false;
}

/**
 * Whether a row can change height after it is drawn at all. A line of text cannot, and is shown on
 * the next frame rather than after a quiet period nobody needs.
 */
export function mayGrow(root: Element): boolean {
    return root.querySelector(".note-embed, img[data-slot=chat-image], [data-chat-pending]") !== null;
}

/**
 * Whether a row holds something that can grow **without saying so**: an embed, whose plugin fetches
 * its own content and marks none of it. Only such a row needs the quiet period.
 *
 * A picture is not one. It is pending until it has loaded (`pendingIn`), and a loaded picture has its
 * final shape — `MessageBody` sizes the frame from it in the same turn — so once nothing is pending a
 * row of pictures needs its height to hold for one look, not for {@link SETTLE_QUIET}. Waiting the
 * full period anyway was most of the time a room with a screenshot in it spent behind "Loading…".
 */
export function growsUnannounced(root: Element): boolean {
    return root.querySelector(".note-embed") !== null;
}

/** Resolves once every element given has settled, or the cap has passed. */
export async function settle(read: () => Element[], options: SettleOptions = {}): Promise<void> {
    const quiet = options.quiet ?? SETTLE_QUIET;
    const cap = options.cap ?? SETTLE_CAP;
    const interval = options.interval ?? 50;
    const started = performance.now();
    let heights: number[] = [];
    let changedAt = started;

    // One frame first, so the rows have been laid out and an embed has had its first chance to start.
    //
    // Raced with a timer, because a frame is not owed to us: a window that is hidden, minimised,
    // occluded or headless runs no frame loop at all, and `requestAnimationFrame` there is a callback
    // that is never called rather than one that is late. Awaited bare, that is the one path out of
    // this function the cap below does not govern — every row of a transcript stays `invisible` for
    // the life of the room, which is exactly how it was found: rows in the page, nothing on screen.
    await Promise.race([
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, Math.min(cap, FRAME_WAIT)))
    ]);

    for (;;) {
        if (options.cancelled?.()) {
            return;
        }
        const now = performance.now();
        const elements = read();
        const next = elements.map((element) => element.getBoundingClientRect().height);
        if (next.length !== heights.length || next.some((height, index) => height !== heights[index])) {
            heights = next;
            changedAt = now;
        }
        if (now - started >= cap) {
            return;
        }
        const growing = elements.filter(mayGrow);
        if (growing.length === 0) {
            return;
        }
        // Held for one look at the least, so a height that moved as the last thing finished is seen.
        const needed = growing.some(growsUnannounced) ? quiet : interval;
        if (!growing.some((element) => pendingIn(element)) && now - changedAt >= needed) {
            return;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, interval));
    }
}
